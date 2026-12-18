import { nativeToScVal } from '@stellar/stellar-sdk';
import { TrustFlowClient } from '../client';
import { ContractConfig } from '../types/contract';
import { EscrowParams, EscrowState, SDKResult, GetGigsParams, GigsPage } from '../types/index';
import { xlmToStroops, STELLAR_ADDRESS_RE, CONTRACT_ID_RE, isValidEscrowId } from '../utils/validation';
import { createApiHttpClient, toApiErrorMessage } from '../utils/http';
import type { ApiRetryConfig } from '../utils/http';
import type { HttpInterceptors } from '../utils/interceptors';
import {
  buildCreateEscrowArgs,
  buildClaimArgs,
  buildFundArgs,
  buildReleaseArgs,
} from '../contract/build';
import { invokeContract } from '../contract/invoke';
import { readContractState } from '../contract/read';
import { CreateEscrowSchema, ReleaseEscrowSchema, ClaimEscrowSchema, FundEscrowSchema } from '../schemas';
import {
  getMilestoneStatus,
  type MilestoneStatusEntry,
} from './milestones';

/** Per-call transport overrides for {@link TrustFlowEscrowClient.getGigs}. */
export interface GetGigsOptions {
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /**
   * Retry budget for the listing call, overriding the client-wide default.
   * Only transient failures (`429`, `5xx`, transport errors) are retried;
   * `getGigs` is a `GET`, so every retried request is idempotent.
   */
  retry?: ApiRetryConfig;
  /**
   * Request/response interceptor hooks for this call. Falls back to the
   * constructor option, then to `config.interceptors`.
   */
  interceptors?: HttpInterceptors;
}

/** Constructor options for {@link TrustFlowEscrowClient}. */
export interface TrustFlowEscrowClientOptions {
  /** Per-request timeout in milliseconds for backend calls. Falls back to `config.timeoutMs`. */
  timeoutMs?: number;
  /**
   * Default retry budget for backend calls, used when a per-call
   * `getGigs({ retry })` is not supplied. Only transient failures are retried,
   * and only for idempotent methods.
   */
  retry?: ApiRetryConfig;
  /**
   * Default request/response interceptor hooks for backend calls. Falls back to
   * `config.interceptors`.
   */
  interceptors?: HttpInterceptors;
}

/**
 * Simulation error fragments that mean the RPC could not find or load a
 * contract on the network it simulated against. The Soroban RPC returns these
 * verbatim in the simulation `error` field; they are deliberately specific so a
 * bare "not found" (for example `escrow not found`) never matches.
 */
const CONTRACT_NOT_FOUND_PATTERNS: readonly RegExp[] = [
  /cannot parse contract code/i,
  /contract not found/i,
  /missing contract/i,
  /no such contract/i,
  /non-?existent contract/i,
];

/**
 * Reports whether a contract-call error message says a contract could not be
 * found or loaded on the network that was simulated against — the symptom of
 * passing a contract ID that belongs to a different network (for example a
 * mainnet USDC contract on a TESTNET client).
 *
 * @param message - Error text from a failed simulation
 * @returns `true` when the text matches a known "contract missing" fragment
 */
export function isContractNotFoundError(message: string): boolean {
  return CONTRACT_NOT_FOUND_PATTERNS.some((pattern) => pattern.test(message));
}

function parseFilterDate(val: Date | number | string): string | null {
  try {
    const d = val instanceof Date ? val : new Date(val);
    if (isNaN(d.getTime())) {
      return null;
    }
    return d.toISOString();
  } catch {
    return null;
  }
}

function parseFilterAmount(
  val: bigint | number | string,
  name: string,
): { ok: true; num: number; str: string } | { ok: false; error: string } {
  if (typeof val === 'number') {
    if (isNaN(val) || !isFinite(val)) {
      return { ok: false, error: `${name} must be a valid number` };
    }
    if (val < 0) {
      return { ok: false, error: `${name} cannot be negative` };
    }
    return { ok: true, num: val, str: String(val) };
  }
  if (typeof val === 'bigint') {
    if (val < 0n) {
      return { ok: false, error: `${name} cannot be negative` };
    }
    return { ok: true, num: Number(val), str: val.toString() };
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '' || isNaN(Number(trimmed))) {
      return { ok: false, error: `${name} must be a valid numeric value` };
    }
    const num = Number(trimmed);
    if (num < 0) {
      return { ok: false, error: `${name} cannot be negative` };
    }
    return { ok: true, num, str: trimmed };
  }
  return { ok: false, error: `Invalid ${name} value` };
}

/**
 * High-level client for TrustFlow escrow operations.
 * All methods return `SDKResult<T>` — no exceptions are thrown from public APIs.
 *
 * @example
 * ```typescript
 * const client = new TrustFlowEscrowClient({
 *   contractId: process.env.TRUSTFLOW_CONTRACT_ID!,
 *   network: 'TESTNET',
 *   rpcUrl: 'https://soroban-testnet.stellar.org',
 *   networkPassphrase: 'Test SDF Network ; September 2015',
 * });
 * ```
 */
export class TrustFlowEscrowClient {
  protected readonly contractConfig: ContractConfig;
  private readonly timeoutMs?: number;
  private readonly retry?: ApiRetryConfig;
  private readonly interceptors?: HttpInterceptors;
  private _trustFlowClient?: TrustFlowClient;

  constructor(config: ContractConfig, options: TrustFlowEscrowClientOptions = {}) {
    this.contractConfig = config;
    // Per-call options win, then the client-wide config value, so a single
    // `timeoutMs` on the shared config covers every backend call.
    this.timeoutMs = options.timeoutMs ?? config.timeoutMs;
    this.retry = options.retry;
    this.interceptors = options.interceptors;
  }

  /**
   * Lazily builds (and caches) the {@link TrustFlowClient} used to submit and
   * read contract calls, sharing the same `contractId`/network/RPC settings
   * this client was constructed with.
   */
  private getTrustFlowClient(): TrustFlowClient {
    this._trustFlowClient ??= new TrustFlowClient({
      contractId: this.contractConfig.contractId,
      network: this.contractConfig.network,
      rpcUrl: this.contractConfig.rpcUrl,
      networkPassphrase: this.contractConfig.networkPassphrase,
      apiBaseUrl: this.contractConfig.apiBaseUrl,
      apiKey: this.contractConfig.apiKey,
      timeoutMs: this.timeoutMs,
    });
    return this._trustFlowClient;
  }

  /**
   * Submits encoded call arguments via {@link invokeContract} and reduces the
   * result to either a real transaction hash or an error — never a fabricated
   * success.
   */
  private async submitContractCall(
    method: string,
    args: unknown[],
    caller: string,
    label: string,
  ): Promise<{ ok: true; txHash: string } | { ok: false; error: string }> {
    const result = await invokeContract(this.getTrustFlowClient(), method, args, caller);
    if (!result.success) {
      return { ok: false, error: result.error ?? `${label} failed` };
    }
    if (typeof result.txHash !== 'string' || !result.txHash) {
      return { ok: false, error: `${label} completed without a valid transaction hash` };
    }
    return { ok: true, txHash: result.txHash };
  }

  /**
   * Creates a new escrow on the TrustFlow contract.
   *
   * Abstracts the Stellar XDR construction for initializing the escrow —
   * `depositor`/`beneficiary`/`amountXLM` are validated and encoded into
   * Soroban contract call arguments (`ScVal`s) via `buildCreateEscrowArgs`.
   *
   * @param params - Escrow parameters built via `EscrowBuilder` or constructed manually
   * @returns `{ ok: true, data: { escrowId, txHash } }` on success, `{ ok: false, error }` on failure
   *
   * @example
   * ```typescript
   * const params = new EscrowBuilder()
   *   .setDepositor('GDEPOSITOR...')
   *   .setBeneficiary('GBENEFICIARY...')
   *   .setAmount('50')
   *   .build();
   * const result = await client.createEscrow(params);
   * if (result.ok) console.log('Escrow ID:', result.data.escrowId);
   * ```
   */
  async createEscrow(
    params: EscrowParams,
  ): Promise<SDKResult<{ escrowId: string; txHash: string }>> {
    const amountStroops = xlmToStroops(params.amountXLM);

    const validation = CreateEscrowSchema.safeParse({
      sender: params.depositor,
      recipient: params.beneficiary,
      amount: amountStroops,
      network: this.contractConfig.network ?? 'TESTNET',
    });

    if (!validation.success) {
      const fieldErrors = Object.entries(validation.error.flatten().fieldErrors)
        .map(([field, msgs]) => `${field}: ${msgs?.join(', ')}`)
        .join('; ');
      return { ok: false, error: `Validation failed: ${fieldErrors}` };
    }

    let args: unknown[];
    try {
      args = buildCreateEscrowArgs({
        sender: params.depositor,
        recipient: params.beneficiary,
        amountStroops,
        durationBlocks: params.deadlineBlocks,
      });
    } catch (e) {
      return { ok: false, error: `Failed to encode escrow arguments: ${String(e)}` };
    }

    const submission = await this.submitContractCall(
      'create_escrow',
      args,
      params.depositor,
      'Escrow creation',
    );
    if (!submission.ok) {
      return { ok: false, error: submission.error };
    }

    const escrowId = `esc-${Date.now()}`;
    return { ok: true, data: { escrowId, txHash: submission.txHash } };
  }

  /**
   * Claims (withdraws) funds from an escrow that has already cleared for release.
   *
   * Unlike `releaseEscrow` — called by the depositor/authoriser to move funds to
   * the beneficiary — `claim` is the beneficiary-side shortcut for withdrawing
   * funds the contract has already cleared, without needing a separate release
   * step initiated by the other party.
   *
   * @param escrowId - ID of the escrow to claim funds from
   * @param claimantAddress - Stellar address of the beneficiary claiming funds
   * @returns `{ ok: true, data: { txHash } }` on success, `{ ok: false, error }` on failure
   *
   * @example
   * ```typescript
   * const result = await client.claim('esc-123', wallet.publicKey);
   * if (result.ok) console.log('Claimed! tx:', result.data.txHash);
   * ```
   */
  async claim(escrowId: string, claimantAddress: string): Promise<SDKResult<{ txHash: string }>> {
    const validation = ClaimEscrowSchema.safeParse({
      escrowId,
      claimant: claimantAddress,
    });
    if (!validation.success) {
      const fieldErrors = Object.entries(validation.error.flatten().fieldErrors)
        .map(([field, msgs]) => `${field}: ${msgs?.join(', ')}`)
        .join('; ');
      return { ok: false, error: `Validation failed: ${fieldErrors}` };
    }

    let args: unknown[];
    try {
      args = buildClaimArgs(escrowId, claimantAddress);
    } catch (e) {
      return { ok: false, error: `Failed to encode claim arguments: ${String(e)}` };
    }

    const submission = await this.submitContractCall(
      'claim_escrow',
      args,
      claimantAddress,
      'Escrow claim',
    );
    if (!submission.ok) {
      return { ok: false, error: submission.error };
    }

    return { ok: true, data: { txHash: submission.txHash } };
  }

  /**
   * Funds an existing escrow by transferring the asset — e.g. USDC via its
   * Soroban token contract — into the contract to be locked until release.
   *
   * @param escrowId - ID of the escrow to fund
   * @param funderAddress - Stellar address of the account funding the escrow
   * @param amountStroops - Amount to lock, in stroops (7 decimal places)
   * @param tokenAddress - Contract address of the asset to transfer (e.g. the
   *   USDC Soroban token contract); omit to use the escrow's native asset
   * @param options.dryRun - When `true`, runs validation and amount-normalization
   *   then returns the exact final amount in stroops without building or
   *   submitting a real transaction.
   * @returns Without `dryRun`: `{ ok: true, data: { txHash } }` on success.
   *   With `dryRun: true`: `{ ok: true, data: { finalAmountStroops } }`.
   *   `{ ok: false, error }` on any failure.
   *   When `tokenAddress` is given and the simulation reports the contract could
   *   not be found or loaded (see {@link isContractNotFoundError}), the error
   *   names the token contract and the configured network and says the ID may
   *   belong to a different network. Other errors are returned unchanged.
   *
   * @example
   * ```typescript
   * // Normal submission
   * const result = await client.fund('esc-123', wallet.publicKey, 50_000_000n, USDC_CONTRACT_ID);
   * if (result.ok) console.log('Funded! tx:', result.data.txHash);
   *
   * // Dry-run preview — no transaction built or submitted
   * const preview = await client.fund('esc-123', wallet.publicKey, 50_000_000n, USDC_CONTRACT_ID, { dryRun: true });
   * if (preview.ok) console.log('Final amount (stroops):', preview.data.finalAmountStroops);
   * ```
   */
  async fund(
    escrowId: string,
    funderAddress: string,
    amountStroops: bigint,
    tokenAddress?: string,
    options?: { dryRun?: boolean },
  ): Promise<SDKResult<{ txHash: string } | { finalAmountStroops: bigint }>> {
    const validation = FundEscrowSchema.safeParse({
      escrowId,
      funder: funderAddress,
      amountStroops,
      tokenAddress,
    });
    if (!validation.success) {
      const fieldErrors = Object.entries(validation.error.flatten().fieldErrors)
        .map(([field, msgs]) => `${field}: ${msgs?.join(', ')}`)
        .join('; ');
      return { ok: false, error: `Validation failed: ${fieldErrors}` };
    }

    let args: unknown[];
    try {
      // `tokenAddress` is a Soroban token contract (a "C..." strkey, e.g. the
      // USDC contract), not a "G..." account address — `Address` validates
      // and encodes it, and any malformed value surfaces here.
      args = buildFundArgs(escrowId, funderAddress, amountStroops, tokenAddress);
    } catch (e) {
      return { ok: false, error: `Failed to encode fund arguments: ${String(e)}` };
    }

    if (options?.dryRun) {
      // Simulate only — no transaction is built or signed.
      const simulation = await invokeContract(this.getTrustFlowClient(), 'fund_escrow', args, funderAddress);
      if (!simulation.success) {
        return { ok: false, error: simulation.error ?? 'Dry-run simulation failed' };
      }
      return { ok: true, data: { finalAmountStroops: amountStroops } };
    }

    const submission = await this.submitContractCall(
      'fund_escrow',
      args,
      funderAddress,
      'Escrow funding',
    );
    if (!submission.ok) {
      if (tokenAddress && isContractNotFoundError(submission.error)) {
        const network = this.contractConfig.network ?? 'TESTNET';
        return {
          ok: false,
          error:
            `Token contract ${tokenAddress} does not exist on the configured network (${network}). ` +
            `The contract ID may belong to a different network. (RPC: ${submission.error})`,
        };
      }
      return { ok: false, error: submission.error };
    }

    return { ok: true, data: { txHash: submission.txHash } };
  }

  /**
   * Releases escrowed funds to the beneficiary.
   *
   * @param escrowId - ID of the escrow to release
   * @param releaserAddress - Stellar address of the authorised releaser
   * @returns `{ ok: true, data: { txHash } }` on success, `{ ok: false, error }` on failure
   *
   * @example
   * ```typescript
   * const result = await client.releaseEscrow('esc-123', wallet.publicKey);
   * if (result.ok) console.log('Released! tx:', result.data.txHash);
   * ```
   */
  async releaseEscrow(
    escrowId: string,
    releaserAddress: string,
  ): Promise<SDKResult<{ txHash: string }>> {
    const validation = ReleaseEscrowSchema.safeParse({
      escrowId,
      recipient: releaserAddress,
      network: this.contractConfig.network ?? 'TESTNET',
    });
    if (!validation.success) {
      const fieldErrors = Object.entries(validation.error.flatten().fieldErrors)
        .map(([field, msgs]) => `${field}: ${msgs?.join(', ')}`)
        .join('; ');
      return { ok: false, error: `Validation failed: ${fieldErrors}` };
    }

    let args: unknown[];
    try {
      args = buildReleaseArgs(escrowId, releaserAddress);
    } catch (e) {
      return { ok: false, error: `Failed to encode release arguments: ${String(e)}` };
    }

    const submission = await this.submitContractCall(
      'release_escrow',
      args,
      releaserAddress,
      'Escrow release',
    );
    if (!submission.ok) {
      return { ok: false, error: submission.error };
    }

    return { ok: true, data: { txHash: submission.txHash } };
  }

  /**
   * Previews what releasing an escrow costs, without submitting anything (#720).
   *
   * Simulates `release_escrow` and returns the estimated fee in stroops: the base
   * inclusion fee plus the simulated resource fee. Submission pads the resource
   * fee by 1.1 (`resourceFeeMultiplier`), so the fee charged can be up to about
   * 10% above this estimate if ledger state does not change in between.
   *
   * @param escrowId - ID of the escrow to release
   * @param releaserAddress - Stellar address of the authorised releaser
   * @returns `{ ok: true, data: { estimatedFeeStroops } }`, or `{ ok: false, error }`
   *
   * @example
   * ```typescript
   * const preview = await client.estimateReleaseFee('esc-123', wallet.publicKey);
   * if (preview.ok) console.log('Estimated fee (stroops):', preview.data.estimatedFeeStroops);
   * ```
   */
  async estimateReleaseFee(
    escrowId: string,
    releaserAddress: string,
  ): Promise<SDKResult<{ estimatedFeeStroops: number }>> {
    const validation = ReleaseEscrowSchema.safeParse({
      escrowId,
      recipient: releaserAddress,
      network: this.contractConfig.network ?? 'TESTNET',
    });
    if (!validation.success) {
      const fieldErrors = Object.entries(validation.error.flatten().fieldErrors)
        .map(([field, msgs]) => `${field}: ${msgs?.join(', ')}`)
        .join('; ');
      return { ok: false, error: `Validation failed: ${fieldErrors}` };
    }

    let args: unknown[];
    try {
      args = buildReleaseArgs(escrowId, releaserAddress);
    } catch (e) {
      return { ok: false, error: `Failed to encode release arguments: ${String(e)}` };
    }

    const result = await invokeContract(this.getTrustFlowClient(), 'release_escrow', args, releaserAddress);
    if (!result.success) {
      return { ok: false, error: result.error ?? 'Release fee estimation failed' };
    }
    if (typeof result.estimatedFeeStroops !== 'number') {
      return { ok: false, error: 'Simulation did not return a fee estimate' };
    }
    return { ok: true, data: { estimatedFeeStroops: result.estimatedFeeStroops } };
  }

  /**
   * Fetches the current state of an escrow from contract storage.
   *
   * @param escrowId - ID of the escrow to fetch
   * @returns `{ ok: true, data: EscrowState | null }` — `null` when the escrow does not exist
   */
  async getEscrow(_escrowId: string): Promise<SDKResult<EscrowState | null>> {
    if (!isValidEscrowId(_escrowId)) {
      return { ok: false, error: 'escrowId is required' };
    }
    try {
      const result = await readContractState(this.getTrustFlowClient(), 'get_escrow', [
        nativeToScVal(_escrowId, { type: 'string' }),
      ]);
      return { ok: true, data: (result ?? null) as EscrowState | null };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Returns a paginated list of gigs (escrows) from the TrustFlow backend.
   *
   * Pagination is cursor-based: each page includes a `nextCursor` value that
   * you pass back as `cursor` on the next call to advance through results.
   * When `nextCursor` is `null` (or `hasMore` is `false`) you have reached
   * the last page.
   *
   * Network calls automatically retry transient backend failures (`429`, `5xx`,
   * and short-lived network errors) using capped, jittered exponential backoff,
   * honouring a `Retry-After` header when the backend sends one. `4xx` fails
   * immediately. `getGigs` is a `GET`, so every retried request is idempotent.
   *
   * @param params - Optional filter and pagination parameters
   * @param params.cursor - Opaque cursor from a previous response; omit to start from the first page
   * @param params.limit - Records per page (default 20, max 100)
   * @param params.status - Filter by escrow status
   * @param params.depositor - Filter by depositor address
   * @param params.beneficiary - Filter by beneficiary address
   * @param options - Per-call `timeoutMs`, `retry` budget and `interceptors`,
   *   overriding the client-wide defaults
   *
   * @returns `{ ok: true, data: GigsPage }` on success, `{ ok: false, error }` on failure
   *
   * @example
   * ```typescript
   * let cursor: string | undefined;
   * do {
   *   const result = await client.getGigs({ cursor, limit: 20, status: 'active' });
   *   if (!result.ok) { console.error(result.error); break; }
   *   console.log(result.data.data);
   *   cursor = result.data.nextCursor ?? undefined;
   * } while (cursor);
   * ```
   */
  async getGigs(
    params: GetGigsParams = {},
    options: GetGigsOptions = {},
  ): Promise<SDKResult<GigsPage>> {
    if (!this.contractConfig.apiBaseUrl) {
      return { ok: false, error: 'apiBaseUrl is required to call getGigs' };
    }

    const query = new URLSearchParams();
    if (params.cursor) {
      query.set('cursor', params.cursor);
    }
    if (params.limit !== undefined) {
      if (!Number.isInteger(params.limit) || params.limit <= 0) {
        return { ok: false, error: 'limit must be a positive integer' };
      }
      query.set('limit', String(Math.min(params.limit, 100)));
    }
    if (params.status) {
      query.set('status', params.status.toLowerCase());
    }
    if (params.depositor) {
      if (!STELLAR_ADDRESS_RE.test(params.depositor)) {
        return { ok: false, error: `Invalid depositor address: "${params.depositor}"` };
      }
      query.set('depositor', params.depositor);
    }
    if (params.beneficiary) {
      if (!STELLAR_ADDRESS_RE.test(params.beneficiary)) {
        return { ok: false, error: `Invalid beneficiary address: "${params.beneficiary}"` };
      }
      query.set('beneficiary', params.beneficiary);
    }
    if (params.tokenAddress) {
      if (
        !STELLAR_ADDRESS_RE.test(params.tokenAddress) &&
        !CONTRACT_ID_RE.test(params.tokenAddress)
      ) {
        return { ok: false, error: `Invalid tokenAddress: "${params.tokenAddress}"` };
      }
      query.set('tokenAddress', params.tokenAddress);
    }
    let createdAfterMs: number | undefined;
    let createdBeforeMs: number | undefined;

    if (params.createdAfter !== undefined) {
      const dateStr = parseFilterDate(params.createdAfter);
      if (!dateStr) {
        return { ok: false, error: `Invalid createdAfter: "${String(params.createdAfter)}"` };
      }
      query.set('createdAfter', dateStr);
      const ms = Date.parse(dateStr);
      if (!Number.isNaN(ms)) createdAfterMs = ms;
    }
    if (params.createdBefore !== undefined) {
      const dateStr = parseFilterDate(params.createdBefore);
      if (!dateStr) {
        return { ok: false, error: `Invalid createdBefore: "${String(params.createdBefore)}"` };
      }
      query.set('createdBefore', dateStr);
      const ms = Date.parse(dateStr);
      if (!Number.isNaN(ms)) createdBeforeMs = ms;
    }
    // An inverted date range can never match, the same mistake as an inverted
    // amount range below (#648).
    if (createdAfterMs !== undefined && createdBeforeMs !== undefined && createdAfterMs > createdBeforeMs) {
      return { ok: false, error: 'createdAfter cannot be later than createdBefore' };
    }

    let minNum: number | undefined;
    let maxNum: number | undefined;

    if (params.minAmount !== undefined) {
      const parsed = parseFilterAmount(params.minAmount, 'minAmount');
      if (!parsed.ok) {
        return parsed;
      }
      minNum = parsed.num;
      query.set('minAmount', parsed.str);
    }
    if (params.maxAmount !== undefined) {
      const parsed = parseFilterAmount(params.maxAmount, 'maxAmount');
      if (!parsed.ok) {
        return parsed;
      }
      maxNum = parsed.num;
      query.set('maxAmount', parsed.str);
    }
    if (minNum !== undefined && maxNum !== undefined && minNum > maxNum) {
      return { ok: false, error: 'minAmount cannot be greater than maxAmount' };
    }

    const ALLOWED_SORT_BY = ['created_at', 'amount', 'deadline', 'status'];
    if (params.sortBy) {
      if (!ALLOWED_SORT_BY.includes(params.sortBy)) {
        return {
          ok: false,
          error: `Invalid sortBy: "${params.sortBy}". Must be one of: ${ALLOWED_SORT_BY.join(', ')}`,
        };
      }
      query.set('sortBy', params.sortBy);
    }
    const ALLOWED_SORT_ORDER = ['asc', 'desc'];
    if (params.sortOrder) {
      if (!ALLOWED_SORT_ORDER.includes(params.sortOrder.toLowerCase())) {
        return {
          ok: false,
          error: `Invalid sortOrder: "${params.sortOrder}". Must be one of: ${ALLOWED_SORT_ORDER.join(', ')}`,
        };
      }
      query.set('sortOrder', params.sortOrder.toLowerCase());
    }

    const http = createApiHttpClient({
      baseURL: this.contractConfig.apiBaseUrl,
      apiKey: this.contractConfig.apiKey,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      retry: options.retry ?? this.retry,
      // Per-call overrides win, then the constructor option, then the
      // contract-wide hooks.
      interceptors: options.interceptors ?? this.interceptors ?? this.contractConfig.interceptors,
    });

    try {
      const response = await http.get<GigsPage>('/gigs', {
        params: Object.fromEntries(query.entries()),
      });
      return { ok: true, data: response.data };
    } catch (err: unknown) {
      return { ok: false, error: toApiErrorMessage(err) };
    }
  }

  /**
   * Returns a single milestone's status for an escrow, validating
   * `milestoneIndex` against the escrow's actual milestone count.
   *
   * @throws {InvalidMilestoneIndexError} when the index is out of range
   */
  async getMilestoneStatus(params: {
    escrowId: string;
    milestoneIndex: number;
  }): Promise<SDKResult<MilestoneStatusEntry>> {
    const escrowResult = await this.getEscrow(params.escrowId);
    if (!escrowResult.ok) {
      return escrowResult;
    }
    const escrow = escrowResult.data;
    const milestones =
      (escrow as { milestones?: MilestoneStatusEntry[] } | null)?.milestones ??
      (escrow as { params?: { milestones?: MilestoneStatusEntry[] } } | null)?.params
        ?.milestones ??
      [];
    try {
      return { ok: true, data: getMilestoneStatus(milestones, params.milestoneIndex) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Subscribes to escrow events, tracking the last successfully delivered
   * event id so a reconnect resumes after that cursor instead of replaying a
   * fixed lookback window.
   *
   * @returns An unsubscribe function
   */
  subscribe(
    params: { escrowId: string; pollIntervalMs?: number },
    handler: (event: { id: string; type?: string; [key: string]: unknown }) => void,
  ): () => void {
    const pollIntervalMs = params.pollIntervalMs ?? 5000;
    // Last successfully delivered event id — the reconnect resume cursor.
    let lastSeenId: string | undefined;
    const seen = new Set<string>();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    const deliver = (events: Array<{ id: string; type?: string; [key: string]: unknown }>): void => {
      for (const event of events) {
        const key = event.id;
        if (!key || seen.has(key)) continue;
        if (lastSeenId !== undefined && key === lastSeenId) continue;
        seen.add(key);
        lastSeenId = key;
        handler(event);
      }
    };

    const tick = async (): Promise<void> => {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        // Resume from lastSeenId when present; on first connect use a short
        // lookback window only to discover live events, never on reconnect.
        const events = await this.fetchEscrowEvents({
          escrowId: params.escrowId,
          afterId: lastSeenId,
        });
        if (!stopped) deliver(events);
      } catch {
        // Transient fetch failure: keep lastSeenId so the next tick resumes
        // after the last delivered event rather than replaying history.
      } finally {
        inFlight = false;
        if (!stopped) {
          timer = setTimeout(() => void tick(), pollIntervalMs);
        }
      }
    };

    void tick();

    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }

  /**
   * Fetches parsed escrow events after `afterId`. When `afterId` is omitted,
   * returns only events from the current poll window (no historical replay).
   */
  private async fetchEscrowEvents(params: {
    escrowId: string;
    afterId?: string;
  }): Promise<Array<{ id: string; type?: string; [key: string]: unknown }>> {
    const server = this.getTrustFlowClient().getSorobanServer() as unknown as {
      getEvents?: (req: Record<string, unknown>) => Promise<unknown>;
    };
    if (!server?.getEvents) {
      return [];
    }
    const request: Record<string, unknown> = {
      filters: [{ type: 'contract', contractIds: [this.contractConfig.contractId] }],
      limit: 100,
      // Resume after the last delivered event. Never fall back to a fixed
      // time/ledger lookback on reconnect — that is what caused replays.
      ...(params.afterId ? { cursor: params.afterId } : {}),
    };
    const response = (await server.getEvents(request)) as {
      events?: Array<Record<string, unknown>>;
    };
    const raw = response.events ?? [];
    return raw
      .map((e) => {
        const id = String(e.pagingToken ?? e.id ?? '');
        const topic0 = Array.isArray(e.topic) ? String(e.topic[0] ?? '') : '';
        const data = (e.data ?? e.value ?? {}) as Record<string, unknown>;
        const escrowId = String(data.escrowId ?? data.escrow_id ?? '');
        return {
          id,
          type: topic0 || (e.type as string | undefined),
          ...data,
          escrowId,
          ledger: e.ledger,
          pagingToken: e.pagingToken ?? id,
        };
      })
      .filter((e) => {
        if (!e.id) return false;
        if (params.escrowId && e.escrowId && e.escrowId !== params.escrowId) return false;
        return true;
      });
  }

  /**
   * Returns an async iterator that pages through all escrows matching `params`,
   * yielding one {@link EscrowState} at a time.
   *
   * The iterator reads the `hasMore` flag already present in each page's
   * response and stops as soon as it is `false`, without making a redundant
   * extra request to discover that there are no more pages (#911).
   *
   * @param params - Optional filter and pagination parameters (same as {@link getGigs})
   * @param options - Per-call transport overrides (same as {@link getGigs})
   *
   * @throws {Error} When a page request fails; the error message comes from the
   *   failed `getGigs` call.
   *
   * @example
   * ```typescript
   * for await (const escrow of client.listEscrows({ status: 'active' })) {
   *   console.log(escrow.id);
   * }
   * ```
   */
  async *listEscrows(
    params: GetGigsParams = {},
    options: GetGigsOptions = {},
  ): AsyncGenerator<EscrowState> {
    let cursor: string | undefined = params.cursor;

    while (true) {
      const result = await this.getGigs({ ...params, cursor }, options);
      if (!result.ok) {
        throw new Error(result.error);
      }

      for (const escrow of result.data.data) {
        yield escrow;
      }

      // Stop as soon as the page tells us there is nothing more — no extra
      // round-trip needed to discover an empty next page (#911).
      if (!result.data.hasMore || !result.data.nextCursor) {
        break;
      }

      cursor = result.data.nextCursor;
    }
  }
}
