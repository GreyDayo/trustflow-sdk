import type { WalletConnection, WalletType } from './types';
import { isWalletRejection } from './types';
import { getFreighter } from './freighter';
import { getAlbedo } from './albedo';
import { TrustFlowError, UserRejectedError } from '../errors';

/** Options for {@link connectWallet}. */
export interface ConnectWalletOptions {
  /**
   * Freighter only: called with the new public key when the user switches
   * accounts in the extension. The SDK registers one `message` listener on
   * `window` for this and removes it on {@link disconnectWallet} or on the next
   * `connectWallet` call, so connect/disconnect cycles never leak listeners (#737).
   */
  onAccountChange?: (publicKey: string) => void;
}

interface MessageTarget {
  addEventListener(
    type: 'message',
    listener: (event: { source?: unknown; data?: unknown }) => void,
  ): void;
  removeEventListener(
    type: 'message',
    listener: (event: { source?: unknown; data?: unknown }) => void,
  ): void;
}

/** The single account-change listener the SDK currently has on `window`, if any. */
let accountWatcher: {
  target: MessageTarget;
  handler: (event: { source?: unknown; data?: unknown }) => void;
} | null = null;

/**
 * Bumped by every `connectWallet` and `disconnectWallet` call. A connect only
 * installs its listener if no newer connect or disconnect happened while it was
 * awaiting the wallet, so overlapping calls can never leave a stray listener.
 */
let connectionGeneration = 0;

/** Removes the account-change listener registered by the last `connectWallet`, if any. */
function stopAccountWatcher(): void {
  connectionGeneration++;
  if (accountWatcher) {
    accountWatcher.target.removeEventListener('message', accountWatcher.handler);
    accountWatcher = null;
  }
}

/** Freighter's content script tags the messages it posts to the page with a `FREIGHTER_*` source. */
function isFreighterMessage(data: unknown): boolean {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as { source?: unknown }).source === 'string' &&
    (data as { source: string }).source.startsWith('FREIGHTER')
  );
}

/**
 * Registers the (single) account-change listener for a Freighter connection.
 * On a Freighter message it re-reads the public key from the wallet — the
 * authoritative answer — and reports it if it changed. Messages that arrive
 * while that read is in flight are ignored, so the read's own response cannot
 * trigger another read. A module-level last-key/last-time guard also collapses
 * two extension events that fire for one logical switch into a single callback
 * (#939).
 */
const ACCOUNT_CHANGE_DEDUPE_MS = 250;
let lastReportedKey: string | null = null;
let lastReportedAt = 0;

function reportAccountChange(
  onAccountChange: (publicKey: string) => void,
  publicKey: string,
): void {
  const now = Date.now();
  if (publicKey === lastReportedKey && now - lastReportedAt < ACCOUNT_CHANGE_DEDUPE_MS) {
    return;
  }
  lastReportedKey = publicKey;
  lastReportedAt = now;
  onAccountChange(publicKey);
}

function startAccountWatcher(
  initialPublicKey: string,
  onAccountChange: (publicKey: string) => void,
): void {
  // Same lookup as `getFreighter()`: the page's `window`, absent outside a browser.
  const target = (globalThis as { window?: Partial<MessageTarget> }).window;
  if (
    !target ||
    typeof target.addEventListener !== 'function' ||
    typeof target.removeEventListener !== 'function'
  ) {
    return;
  }
  let current = initialPublicKey;
  let checking = false;
  const handler = (event: { source?: unknown; data?: unknown }) => {
    if (event.source !== undefined && event.source !== target) return;
    if (!isFreighterMessage(event.data) || checking) return;
    const freighter = getFreighter();
    if (!freighter) return;
    checking = true;
    freighter
      .getPublicKey()
      .then((publicKey) => {
        // Ignore the answer if this listener was removed while it was pending.
        if (accountWatcher?.handler !== handler) return;
        if (publicKey && publicKey !== current) {
          current = publicKey;
          reportAccountChange(onAccountChange, publicKey);
        }
      })
      .catch(() => {
        // A failed re-read is not an account change; keep the last known key.
      })
      .finally(() => {
        checking = false;
      });
  };
  target.addEventListener('message', handler);
  accountWatcher = { target: target as MessageTarget, handler };
}

/** Wallets may name the public network `public` or `pubnet`; the SDK calls it `MAINNET`. */
function normalizeWalletNetwork(name: string): string {
  const upper = name.toUpperCase();
  return upper === 'PUBLIC' || upper === 'PUBNET' ? 'MAINNET' : upper;
}

/**
 * Connection attempts that have not settled yet, keyed by wallet type. Several
 * components mounting at once and each calling `connectWallet()` share the one
 * attempt instead of each opening its own wallet prompt (#741).
 */
const inFlightConnections = new Map<WalletType, Promise<WalletConnection>>();

/**
 * How long to wait for Freighter's `getPublicKey` before treating a silent
 * reject prompt as a user rejection (#935). Some extension builds never settle
 * the promise when the user clicks cancel, leaving `connect()` pending forever.
 */
const FREIGHTER_CONNECT_TIMEOUT_MS = 60_000;

/** Rejects with {@link UserRejectedError} when `promise` has not settled in `ms`. */
function withConnectTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new UserRejectedError(
          `${what} timed out after ${ms}ms; treating the silent prompt as a user rejection`,
        ),
      );
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Attempts to establish a connection with the specified Stellar wallet.
 * If the user rejects the connection dialog, a retryable TrustFlowError with
 * code 'USER_REJECTED' is thrown, leaving the connection state clean for subsequent attempts.
 *
 * Calls made while a connection to the same wallet type is still pending get
 * that pending attempt's promise, so the wallet prompts only once and every
 * caller sees the same result or error. Once the attempt settles, the next call
 * starts a new one, so a retry after a rejection prompts again.
 * @param type - Wallet to connect, defaults to `'freighter'`
 * @param options - `onAccountChange` to be told when the Freighter account changes
 */
export function connectWallet(
  type: WalletType = 'freighter',
  options: ConnectWalletOptions = {},
): Promise<WalletConnection> {
  const pending = inFlightConnections.get(type);
  if (pending) return pending;

  const attempt = openWalletConnection(type, options).finally(() => {
    inFlightConnections.delete(type);
  });
  inFlightConnections.set(type, attempt);
  return attempt;
}

async function openWalletConnection(
  type: WalletType,
  options: ConnectWalletOptions = {},
): Promise<WalletConnection> {
  // A new connection supersedes the previous one, so never stack a second listener (#737).
  stopAccountWatcher();
  const generation = connectionGeneration;
  if (type === 'freighter') {
    const freighter = getFreighter();
    if (!freighter) {
      throw new TrustFlowError('Freighter not installed', 'UNAUTHORIZED');
    }
    try {
      // Freighter can leave `getPublicKey` pending forever when the user hits
      // reject (#935); time out and surface a typed UserRejectedError.
      const publicKey = await withConnectTimeout(
        freighter.getPublicKey(),
        FREIGHTER_CONNECT_TIMEOUT_MS,
        'Freighter connect',
      );
      if (!publicKey) {
        // Freighter installed but no key: almost always a locked wallet (#723).
        // Not a rejection, so it is not reported as USER_REJECTED.
        throw new TrustFlowError(
          'Freighter returned no public key. It may be locked: unlock Freighter and try again.',
          'UNAUTHORIZED',
        );
      }
      const reportedNetwork = await freighter.getNetwork();
      const network = reportedNetwork ? normalizeWalletNetwork(reportedNetwork) : 'TESTNET';
      if (options.onAccountChange && generation === connectionGeneration) {
        startAccountWatcher(publicKey, options.onAccountChange);
      }
      return { type: 'freighter', publicKey, network };
    } catch (e: unknown) {
      if (e instanceof UserRejectedError) throw e;
      if (isWalletRejection(e)) {
        throw new UserRejectedError(
          e instanceof Error ? e.message : 'User rejected Freighter connection',
          e,
        );
      }
      if (e instanceof TrustFlowError) throw e;
      throw TrustFlowError.wrap(e, 'UNAUTHORIZED');
    }
  }

  if (type === 'albedo') {
    const albedo = getAlbedo();
    if (!albedo) {
      throw new TrustFlowError('Albedo not available', 'UNAUTHORIZED');
    }
    try {
      const res = await albedo.publicKey();
      if (!res?.pubkey) {
        throw TrustFlowError.userRejected('User rejected Albedo connection');
      }
      // Use the same fallback as the Freighter path when the wallet does not report a network.
      const network = res.network ? normalizeWalletNetwork(res.network) : 'TESTNET';
      return { type: 'albedo', publicKey: res.pubkey, network };
    } catch (e: unknown) {
      if (e instanceof UserRejectedError) throw e;
      if (isWalletRejection(e)) {
        throw new UserRejectedError(
          e instanceof Error ? e.message : 'User rejected Albedo connection',
          e,
        );
      }
      if (e instanceof TrustFlowError) throw e;
      throw TrustFlowError.wrap(e, 'UNAUTHORIZED');
    }
  }

  throw new TrustFlowError(`Wallet type ${type} not supported`, 'UNAUTHORIZED');
}

/**
 * Disconnects the wallet. Most Stellar wallets have no disconnect API, so this
 * clears the SDK's local state: in particular it removes the account-change
 * listener registered by {@link connectWallet}, leaving none behind (#737).
 */
export async function disconnectWallet(): Promise<void> {
  stopAccountWatcher();
}

/** Options for {@link disconnectAll}. */
export interface DisconnectAllOptions {
  /**
   * Called once for every wallet that is disconnected, with the wallet's
   * public key. Mirrors the per-wallet `disconnected` event that
   * `disconnect()` would fire for a single wallet, so listeners registered
   * for the normal per-wallet flow are not silently skipped during a bulk
   * disconnect (#1007).
   */
  onDisconnected?: (publicKey: string) => void;
  /**
   * Called once after every wallet in the session has been disconnected.
   * Receives the list of public keys that were disconnected.
   */
  onAllDisconnected?: (publicKeys: string[]) => void;
}

/**
 * Disconnects every wallet in a multi-wallet session and emits the standard
 * per-wallet `disconnected` callback for each one before emitting the
 * aggregate `allDisconnected` callback (#1007).
 *
 * This ensures listeners registered for the normal per-wallet disconnect
 * event still fire during a bulk disconnect, so callers can react to each
 * individual state change rather than only the aggregate.
 *
 * @param connections - The wallet connections to disconnect (public keys)
 * @param options - `onDisconnected` per-wallet callback; `onAllDisconnected`
 *   aggregate callback fired after all wallets have been disconnected
 *
 * @example
 * ```typescript
 * await disconnectAll(
 *   [{ publicKey: 'GABC...', type: 'freighter', network: 'TESTNET' }],
 *   {
 *     onDisconnected: (pk) => console.log('disconnected:', pk),
 *     onAllDisconnected: (pks) => console.log('all disconnected', pks),
 *   },
 * );
 * ```
 */
export async function disconnectAll(
  connections: Array<{ publicKey: string }>,
  options: DisconnectAllOptions = {},
): Promise<void> {
  const disconnected: string[] = [];

  for (const connection of connections) {
    // Clear the SDK's local state (account-change listener etc.) for each wallet.
    await disconnectWallet();
    disconnected.push(connection.publicKey);
    // Fire the standard per-wallet event so listeners registered for the
    // normal single-wallet disconnect path are not silently skipped (#1007).
    options.onDisconnected?.(connection.publicKey);
  }

  // Fire the aggregate event once all wallets have been disconnected.
  options.onAllDisconnected?.(disconnected);
}
