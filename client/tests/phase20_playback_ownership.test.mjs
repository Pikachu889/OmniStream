import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaybackOwnershipCoordinator } from '../src/lib/playbackOwnership.js';
import { getPlaybackSessionKey, loadPlaybackSession, savePlaybackSession } from '../src/lib/playbackSession.js';

function createStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function createBrowser(storage) {
  const listeners = new Map();
  return {
    localStorage: storage,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event) {
      for (const listener of listeners.get(event.type) || []) listener(event);
    },
  };
}

class MockBroadcastChannel {
  static channels = new Map();
  static paused = false;
  static pending = [];

  constructor(name) {
    this.name = name;
    this.listeners = new Set();
    this.closed = false;
    if (!MockBroadcastChannel.channels.has(name)) MockBroadcastChannel.channels.set(name, new Set());
    MockBroadcastChannel.channels.get(name).add(this);
  }

  addEventListener(type, listener) {
    if (type === 'message') this.listeners.add(listener);
  }

  removeEventListener(type, listener) {
    if (type === 'message') this.listeners.delete(listener);
  }

  postMessage(data) {
    if (MockBroadcastChannel.paused) {
      MockBroadcastChannel.pending.push({ name: this.name, data });
      return;
    }
    MockBroadcastChannel.deliver(this.name, data);
  }

  static deliver(name, data) {
    for (const channel of MockBroadcastChannel.channels.get(name) || []) {
      if (!channel.closed) {
        for (const listener of [...channel.listeners]) listener({ data });
      }
    }
  }

  static flush() {
    let guard = 0;
    while (MockBroadcastChannel.pending.length > 0 && guard++ < 50) {
      const batch = MockBroadcastChannel.pending.splice(0);
      for (const item of batch) MockBroadcastChannel.deliver(item.name, item.data);
    }
  }

  close() {
    this.closed = true;
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

class MockWebLocks {
  constructor({ manual = false } = {}) {
    this.held = new Map();
    this.waiting = new Map();
    this.requests = [];
    this.pendingRequests = [];
    this.manual = manual;
  }

  request(name, options, callback) {
    this.requests.push({ name, mode: options?.mode });
    return new Promise((resolve, reject) => {
      const invoke = () => {
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          this.held.delete(name);
          const next = this.waiting.get(name)?.shift();
          if (next) queueMicrotask(next);
        };
        this.held.set(name, release);
        Promise.resolve()
          .then(() => callback({ name }))
          .then(
            (value) => { release(); resolve(value); },
            (error) => { release(); reject(error); },
          );
      };
      const acquire = () => {
        if (this.held.has(name)) {
          if (!this.waiting.has(name)) this.waiting.set(name, []);
          this.waiting.get(name).push(acquire);
          return;
        }
        invoke();
      };
      if (this.manual) this.pendingRequests.push({ invoke, acquire });
      else acquire();
    });
  }

  grantNext() {
    const next = this.pendingRequests.shift();
    if (!next) return false;
    next.invoke();
    return true;
  }
}

function installBrowserEnv({ withLocks = true, manualLocks = false, withChannel = true } = {}) {
  const oldWindow = globalThis.window;
  const oldChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const storage = createStorage();
  const locks = new MockWebLocks({ manual: manualLocks });
  globalThis.window = createBrowser(storage);
  if (withChannel) {
    Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: MockBroadcastChannel });
  } else {
    delete globalThis.BroadcastChannel;
  }
  if (withLocks) {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } });
  } else {
    delete globalThis.navigator;
  }
  return {
    storage,
    locks,
    restore() {
      MockBroadcastChannel.channels.clear();
      MockBroadcastChannel.paused = false;
      MockBroadcastChannel.pending = [];
      globalThis.window = oldWindow;
      if (oldChannel) Object.defineProperty(globalThis, 'BroadcastChannel', oldChannel);
      else delete globalThis.BroadcastChannel;
      if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator);
      else delete globalThis.navigator;
    },
  };
}

function attachStorageEvents(storage, browser, writtenMessages = []) {
  const originalSetItem = storage.setItem.bind(storage);
  storage.setItem = (key, value) => {
    originalSetItem(key, value);
    writtenMessages.push({ key, value: String(value) });
    browser.dispatchEvent({ type: 'storage', key, newValue: String(value) });
  };
  return () => { storage.setItem = originalSetItem; };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sessionPayload = (overrides = {}) => ({
  v: 2,
  savedAt: Date.now(),
  queue: [{ uid: 'q-1', track: { master_track_id: 3, title: 'Mock' } }],
  currentUid: 'q-1',
  activeTrack: { master_track_id: 3, title: 'Mock' },
  volume: 0,
  muted: true,
  ...overrides,
});

test('Phase 20: claimPlaybackOwnership hands off audio lock after synchronous yield ACK and ignores late events', async () => {
  const env = installBrowserEnv();
  const beforeYields = [];
  const yielded = [];
  const tabA = createPlaybackOwnershipCoordinator({
    tabId: 'tab-a',
    onBeforeYield: (e) => beforeYields.push(e),
    onYieldOwnership: (e) => yielded.push(e),
  });
  const tabB = createPlaybackOwnershipCoordinator({ tabId: 'tab-b' });
  try {
    tabA.setAccount(7);
    tabB.setAccount(7);

    const first = await tabA.claimPlaybackOwnership();
    assert.equal(first.ok, true);
    assert.equal(first.lockAcquired, true);
    tabA.markDirty();
    assert.equal(tabA.writeIfOwner(sessionPayload(), { audioActive: true }).ok, true);
    await tick();
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true);
    assert.equal(tabB.hasActiveRemoteAudioOwner(), true);

    const claimed = await tabB.claimPlaybackOwnership();
    assert.equal(claimed.ok, true);
    assert.equal(claimed.lockAcquired, true);
    assert.equal(claimed.ownerEpoch, first.ownerEpoch + 1);
    assert.equal(beforeYields.length, 1, 'old audio owner must stop before releasing lock');
    assert.match(beforeYields[0].claimId, /^claim-/);
    assert.equal(beforeYields[0].wantsAudio, true);
    assert.equal(yielded.length, 1);
    assert.equal(tabA.isOwner(), false);
    assert.equal(tabA.isAudioOwner(), false);
    assert.equal(tabB.isAudioOwner(), true);
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true);

    // Late storage event from yielded tab with lower epoch must not resurrect ownership.
    globalThis.window.dispatchEvent({
      type: 'storage',
      key: getPlaybackSessionKey(7),
      newValue: JSON.stringify({ ...sessionPayload(), ownerTabId: 'tab-a', ownerEpoch: first.ownerEpoch, writeSeq: 99 }),
    });
    assert.equal(tabB.isAudioOwner(), true);
    assert.equal(tabB.getCursor().ownerEpoch, claimed.ownerEpoch);
  } finally {
    tabA.destroy();
    tabB.destroy();
    env.restore();
  }
});

test('Phase 20: queue mutation requests are ACKed by the active remote owner and scoped by account', async () => {
  const env = installBrowserEnv();
  const mutations = [];
  const tabA = createPlaybackOwnershipCoordinator({
    tabId: 'tab-a',
    onQueueMutationRequest: (mutation, sender) => {
      mutations.push({ mutation, sender });
      return Promise.resolve({
        ok: Boolean(mutation.accept),
        snapshot: mutation.accept
          ? {
            ...sessionPayload({ queue: [{ uid: 'q-2', track: { master_track_id: 9, title: 'Added' } }], currentUid: 'q-2' }),
            ownerEpoch: tabA.getCursor().ownerEpoch,
            writeSeq: tabA.getCursor().writeSeq + 1,
          }
          : null,
        reason: mutation.accept ? '' : 'Rejected by player',
      });
    },
  });
  const tabB = createPlaybackOwnershipCoordinator({ tabId: 'tab-b' });
  try {
    assert.equal((await tabA.requestQueueMutation({ op: 'add' })).noPeer, true, 'no remote owner means no request');

    tabA.setAccount(7);
    tabB.setAccount(7);
    const claimed = await tabA.claimPlaybackOwnership();
    tabA.markDirty();
    tabA.writeIfOwner(sessionPayload(), { audioActive: true });
    await tick();
    assert.equal(tabB.hasActiveRemoteAudioOwner(), true);

    const ok = await tabB.requestQueueMutation({ op: 'add', accept: true });
    assert.equal(ok.ok, true);
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0].sender, 'tab-b');
    assert.equal(ok.snapshot.queue[0].uid, 'q-2');
    assert.equal(tabB.getCursor().writeSeq, claimed.writeSeq + 2);

    const rejected = await tabB.requestQueueMutation({ op: 'remove', accept: false });
    assert.equal(rejected.ok, false);
    assert.match(rejected.reason, /Rejected by player/);

    // Cross-account claims must be ignored by scope.
    const other = createPlaybackOwnershipCoordinator({ tabId: 'tab-other' });
    other.setAccount(8);
    const otherClaim = await other.claimPlaybackOwnership();
    assert.equal(otherClaim.ok, true);
    assert.equal(tabB.isAudioOwner(), false);
    assert.equal(tabB.hasActiveRemoteAudioOwner(), true, 'scope 8 must not replace scope 7 audio owner');
    other.destroy();
  } finally {
    tabA.destroy();
    tabB.destroy();
    env.restore();
  }
});

test('Phase 20: dead-tab remote owner expiry and account switch cancel pending queue mutations', async () => {
  const env = installBrowserEnv();
  const realNow = Date.now;
  const now = realNow();
  const tabB = createPlaybackOwnershipCoordinator({ tabId: 'tab-b' });
  try {
    Date.now = () => now;
    tabB.setAccount(7);
    const remoteSession = {
      ...sessionPayload({ savedAt: now }),
      ownerTabId: 'dead-tab',
      ownerEpoch: 4,
      writeSeq: 1,
    };
    savePlaybackSession(7, remoteSession, env.storage, now);
    const snapshotMessage = (savedAt, writeSeq) => ({
      type: 'playback_snapshot',
      scope: '7',
      ownerTabId: 'dead-tab',
      ownerEpoch: 4,
      writeSeq,
      audioActive: true,
      snapshot: { ...remoteSession, savedAt, writeSeq, audioActive: true },
    });
    MockBroadcastChannel.deliver('omnistream.playback.sync.v1', snapshotMessage(now, 1));
    assert.equal(tabB.hasActiveRemoteAudioOwner(), true);

    Date.now = () => now + 61_000;
    assert.equal(tabB.hasActiveRemoteAudioOwner(), false, '60s remote-owner heuristic must expire');
    const noPeer = await tabB.requestQueueMutation({ op: 'add' }, { timeoutMs: 40 });
    assert.equal(noPeer.noPeer, true);

    Date.now = () => now + 62_000;
    MockBroadcastChannel.deliver('omnistream.playback.sync.v1', snapshotMessage(now + 62_000, 2));
    assert.equal(tabB.hasActiveRemoteAudioOwner(), true, 'fresh audio-active snapshot restores remote owner');
    const pending = tabB.requestQueueMutation({ op: 'add' }, { timeoutMs: 500 });
    tabB.setAccount(7);
    const cancelled = await pending;
    assert.equal(cancelled.ok, false);
    assert.match(cancelled.reason, /Account or tab changed/);
  } finally {
    Date.now = realNow;
    tabB.destroy();
    env.restore();
  }
});

test('Phase 20: concurrent same-epoch claims yield one audio owner and reject a late Web Lock grant', async () => {
  const env = installBrowserEnv({ manualLocks: true });
  const beforeYields = [];
  const yielded = [];
  const makeTab = (tabId) => createPlaybackOwnershipCoordinator({
    tabId,
    onBeforeYield: (e) => beforeYields.push({ tabId, ...e }),
    onYieldOwnership: (e) => yielded.push({ tabId, ...e }),
  });
  const tabA = makeTab('tab-a');
  const tabB = makeTab('tab-b');
  const tabC = makeTab('tab-c');
  try {
    tabA.setAccount(7);
    tabB.setAccount(7);
    tabC.setAccount(7);

    const claimA = tabA.claimPlaybackOwnership({ timeoutMs: 2000 });
    assert.equal(env.locks.grantNext(), true, 'grant initial exclusive lock to tab-a');
    const a = await claimA;
    assert.equal(a.ok, true);
    assert.equal(a.ownerEpoch, 1);
    tabA.markDirty();
    tabA.writeIfOwner(sessionPayload(), { audioActive: true });
    await tick();
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true);
    assert.equal(tabB.hasActiveRemoteAudioOwner(), true);
    assert.equal(tabC.hasActiveRemoteAudioOwner(), true);

    MockBroadcastChannel.paused = true;
    const claimB = tabB.claimPlaybackOwnership({ timeoutMs: 120 });
    const claimC = tabC.claimPlaybackOwnership({ timeoutMs: 120 });
    assert.equal(env.locks.pendingRequests.length, 2, 'both challengers request the exclusive audio lock');
    MockBroadcastChannel.flush();

    // tab-a synchronously accepts tab-b's claim and sends a yield ACK; tab-c then wins the
    // deterministic same-epoch tie-break over tab-b. Grant tab-b's stale lock AFTER that yield.
    assert.equal(beforeYields.length, 1);
    assert.equal(beforeYields[0].tabId, 'tab-a');
    assert.equal(yielded.length, 1);
    await tick();
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), false, 'yielded owner released its lock');

    assert.equal(env.locks.grantNext(), true);
    const b = await claimB;
    assert.equal(b.ok, false);
    assert.equal(b.superseded, true);
    assert.notEqual(b.lockAcquired, true);
    assert.equal(tabB.isOwner(), false);
    assert.equal(tabB.isAudioOwner(), false);
    assert.equal(tabB.hasActiveRemoteAudioOwner(), true);
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), false,
      'late stale lock grant after accepted yield must not leave an audio lock held');

    assert.equal(env.locks.grantNext(), true);
    const c = await claimC;
    assert.equal(c.ok, true);
    assert.equal(c.ownerEpoch, 2);
    assert.equal(c.lockAcquired, true);
    assert.equal(tabC.isOwner(), true);
    assert.equal(tabC.isAudioOwner(), true);
    assert.equal(tabB.isAudioOwner(), false);
    assert.equal(tabA.isAudioOwner(), false);
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true);
  } finally {
    tabA.destroy();
    tabB.destroy();
    tabC.destroy();
    env.restore();
  }
});

test('Phase 20: without Web Locks, same-epoch claims converge on one audio owner via tie-breaker and storage CAS', async () => {
  const env = installBrowserEnv({ withLocks: false });
  savePlaybackSession(7, {
    ...sessionPayload(),
    ownerTabId: 'legacy-tab',
    ownerEpoch: 5,
    writeSeq: 0,
  }, env.storage, Date.now());

  const tabB = createPlaybackOwnershipCoordinator({ tabId: 'tab-b' });
  const tabC = createPlaybackOwnershipCoordinator({ tabId: 'tab-c' });
  try {
    tabB.setAccount(7);
    tabC.setAccount(7);
    MockBroadcastChannel.paused = true;
    const claimB = tabB.claimPlaybackOwnership({ timeoutMs: 60 });
    const claimC = tabC.claimPlaybackOwnership({ timeoutMs: 60 });
    MockBroadcastChannel.flush();
    const [b, c] = await Promise.all([claimB, claimC]);
    assert.equal(b.ok, false);
    assert.equal(b.superseded, true);
    assert.equal(b.ownerEpoch, undefined);
    assert.equal(c.ok, true);
    assert.equal(c.ownerEpoch, 6);
    assert.equal(tabB.isAudioOwner(), false);
    assert.equal(tabC.isAudioOwner(), true);
    const stored = loadPlaybackSession(7, env.storage);
    assert.equal(stored.ownerTabId, 'tab-c');
    assert.equal(stored.ownerEpoch, 6);
    assert.equal(stored.audioActive, true);
  } finally {
    tabB.destroy();
    tabC.destroy();
    env.restore();
  }
});

test('Phase 20: active audio lease refuses mutation-only claim, keeps Web Lock, and ACKs queue mutations', async () => {
  const env = installBrowserEnv();
  const beforeYields = [];
  const oldOwner = createPlaybackOwnershipCoordinator({
    tabId: 'audio-tab',
    onBeforeYield: () => beforeYields.push('audio'),
    onQueueMutationRequest: (mutation, sender) => Promise.resolve({
      ok: Boolean(mutation.accept),
      snapshot: mutation.accept
        ? {
          ...sessionPayload({ queue: [{ uid: 'q-2', track: { master_track_id: 9, title: 'Added' } }], currentUid: 'q-2' }),
          ownerEpoch: oldOwner.getCursor().ownerEpoch,
          writeSeq: oldOwner.getCursor().writeSeq + 1,
        }
        : null,
      reason: mutation.accept ? '' : 'Rejected by player',
    }),
  });
  const mutator = createPlaybackOwnershipCoordinator({ tabId: 'mutator-tab' });
  try {
    oldOwner.setAccount(7);
    mutator.setAccount(7);
    const claimed = await oldOwner.claimPlaybackOwnership();
    oldOwner.markDirty();
    oldOwner.writeIfOwner(sessionPayload(), { audioActive: true });
    await tick();
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true);
    assert.equal(mutator.hasActiveRemoteAudioOwner(), true);

    const mutationClaim = mutator.claimMutationOwnership();
    assert.equal(mutationClaim.ok, false);
    assert.equal(mutationClaim.blockedByAudioOwner, true);
    assert.equal(mutationClaim.ownerEpoch, claimed.ownerEpoch);
    await tick();
    assert.equal(beforeYields.length, 0, 'wantsAudio:false claim must not stop the audio owner');
    assert.equal(oldOwner.isOwner(), true);
    assert.equal(oldOwner.isAudioOwner(), true);
    assert.equal(mutator.isOwner(), false);
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true,
      'active audio owner must retain the Web Lock when mutation-only claim is refused');

    const ack = await mutator.requestQueueMutation({ op: 'add', accept: true });
    assert.equal(ack.ok, true);
    assert.equal(ack.snapshot.queue[0].uid, 'q-2');
    assert.equal(beforeYields.length, 0);
    assert.equal(oldOwner.isAudioOwner(), true);
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true);
  } finally {
    oldOwner.destroy();
    mutator.destroy();
    env.restore();
  }
});

test('Phase 20: storage-only account-scoped lease routes mutation ACKs and ignores stale callbacks', async () => {
  const env = installBrowserEnv({ withChannel: false });
  const writtenMessages = [];
  const detachStorageEvents = attachStorageEvents(env.storage, globalThis.window, writtenMessages);
  const mutationRequests = [];
  let answerMutations = true;
  const owner = createPlaybackOwnershipCoordinator({
    tabId: 'owner-tab',
    onQueueMutationRequest: (mutation, sender) => {
      mutationRequests.push({ mutation, sender });
      if (!answerMutations) return new Promise(() => {});
      return Promise.resolve({
        ok: true,
        snapshot: {
          ...sessionPayload({ queue: [{ uid: 'q-9', track: { master_track_id: 9, title: 'Queued' } }], currentUid: 'q-9' }),
          ownerEpoch: owner.getCursor().ownerEpoch,
          writeSeq: owner.getCursor().writeSeq + 1,
        },
      });
    },
  });
  const follower = createPlaybackOwnershipCoordinator({ tabId: 'follower-tab' });
  const otherAccount = createPlaybackOwnershipCoordinator({ tabId: 'other-tab' });
  try {
    owner.setAccount(7);
    follower.setAccount(7);
    otherAccount.setAccount(8);
    const claimed = await owner.claimPlaybackOwnership();
    owner.markDirty();
    owner.writeIfOwner(sessionPayload(), { audioActive: true });
    await tick();

    const stored = loadPlaybackSession(7, env.storage);
    assert.equal(stored.ownerTabId, 'owner-tab');
    assert.equal(stored.accountScope, '7');
    assert.equal(stored.audioActive, true);
    assert.equal(follower.hasActiveRemoteAudioOwner(), true);
    assert.equal(otherAccount.hasActiveRemoteAudioOwner(), false);
    assert.equal(otherAccount.claimMutationOwnership().ok, true, 'other account scope is not blocked by scope 7 lease');

    const ack = await follower.requestQueueMutation({ op: 'add' }, { timeoutMs: 200 });
    assert.equal(ack.ok, true);
    assert.equal(ack.snapshot.queue[0].uid, 'q-9');
    assert.equal(mutationRequests.length, 1);
    assert.equal(mutationRequests[0].sender, 'follower-tab');
    assert.equal(env.locks.held.has('omnistream.playback.audio.7'), true);

    answerMutations = false;
    const timedOut = await follower.requestQueueMutation({ op: 'remove' }, { timeoutMs: 100 });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.peerActive, true);
    assert.equal(timedOut.noPeer, false);

    const staleRequest = writtenMessages
      .map((entry) => { try { return JSON.parse(entry.value); } catch { return null; } })
      .filter((msg) => msg?.type === 'queue_mutation_request')
      .at(-1);
    assert.ok(staleRequest?.requestId);
    const cursorBeforeStaleAck = follower.getCursor();
    globalThis.window.dispatchEvent({
      type: 'storage',
      key: 'omnistream.playback.qmut.v1:7',
      newValue: JSON.stringify({
        type: 'queue_mutation_ack',
        scope: '7',
        requestId: staleRequest.requestId,
        targetTabId: 'follower-tab',
        ownerTabId: 'owner-tab',
        ok: true,
        snapshot: {
          ...sessionPayload({ queue: [{ uid: 'q-stale', track: { master_track_id: 9, title: 'Stale' } }], currentUid: 'q-stale' }),
          ownerEpoch: claimed.ownerEpoch,
          writeSeq: 99,
          accountScope: '7',
        },
      }),
    });
    assert.deepEqual(follower.getCursor(), cursorBeforeStaleAck, 'late mutation ACK after timeout must be ignored');
  } finally {
    detachStorageEvents();
    owner.destroy();
    follower.destroy();
    otherAccount.destroy();
    env.restore();
  }
});
