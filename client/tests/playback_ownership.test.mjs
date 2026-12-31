import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPlaybackOwnershipCoordinator,
  isRevisionNewer,
  saveOwnedPlaybackSession,
} from '../src/lib/playbackOwnership.js';
import { getPlaybackSessionKey, savePlaybackSession } from '../src/lib/playbackSession.js';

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
    for (const channel of MockBroadcastChannel.channels.get(this.name) || []) {
      if (channel !== this && !channel.closed) {
        for (const listener of channel.listeners) listener({ data });
      }
    }
  }

  close() {
    this.closed = true;
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('playback revisions order by ownership epoch then sequence', () => {
  assert.equal(isRevisionNewer({ ownerEpoch: 2, writeSeq: 0 }, { ownerEpoch: 1, writeSeq: 99 }), true);
  assert.equal(isRevisionNewer({ ownerEpoch: 2, writeSeq: 4 }, { ownerEpoch: 2, writeSeq: 3 }), true);
  assert.equal(isRevisionNewer({ ownerEpoch: 2, writeSeq: 3 }, { ownerEpoch: 2, writeSeq: 3 }), false);
  assert.equal(isRevisionNewer({ ownerEpoch: 1, writeSeq: 99 }, { ownerEpoch: 2, writeSeq: 0 }), false);
});

test('same-account tabs hand ownership off and reject stale session writes', async () => {
  const oldWindow = globalThis.window;
  const oldChannel = globalThis.BroadcastChannel;
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const storage = createStorage();
  const lockNames = [];
  globalThis.window = createBrowser(storage);
  globalThis.BroadcastChannel = MockBroadcastChannel;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        request(name, _options, callback) {
          lockNames.push(name);
          return Promise.resolve(callback({ name }));
        },
      },
    },
  });

  const yielded = [];
  const remoteUpdates = [];
  const first = createPlaybackOwnershipCoordinator({
    tabId: 'tab-first',
    onYieldOwnership: (event) => yielded.push(event),
    onRemoteUpdate: (event) => remoteUpdates.push(event),
  });
  const second = createPlaybackOwnershipCoordinator({
    tabId: 'tab-second',
    onRemoteUpdate: (event) => remoteUpdates.push(event),
  });
  const payload = {
    v: 2,
    savedAt: Date.now(),
    queue: [{ uid: 'uid-1', track: { master_track_id: 3, title: 'Mock' } }],
    currentUid: 'uid-1',
    activeTrack: { master_track_id: 3, title: 'Mock' },
    volume: 0,
    muted: true,
  };
  try {
    first.setAccount(7);
    second.setAccount(7);
    first.claimOwnership();
    await tick();
    first.markDirty();
    assert.equal(first.writeIfOwner(payload).ok, true);
    await tick();

    second.claimOwnership();
    await tick();
    assert.equal(first.isOwner(), false);
    assert.equal(yielded.length, 1);
    assert.equal(second.isOwner(), true);
    second.markDirty();
    assert.equal(second.writeIfOwner(payload).ok, true);
    assert.equal(first.writeIfOwner(payload).follower, true);
    assert.equal(lockNames.length, 2);
    assert.ok(lockNames.every((name) => name === 'omnistream.playback.audio.7'));

    const stale = saveOwnedPlaybackSession(7, payload, {
      tabId: 'tab-first',
      ownerEpoch: 1,
      writeSeq: 99,
      storage,
      now: Date.now(),
    });
    assert.equal(stale.conflict, true);
    assert.equal(remoteUpdates.length, 1, 'follower should receive the newer owner snapshot');
  } finally {
    first.destroy();
    second.destroy();
    MockBroadcastChannel.channels.clear();
    globalThis.window = oldWindow;
    globalThis.BroadcastChannel = oldChannel;
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator);
    else delete globalThis.navigator;
  }
});

test('playback ownership snapshots stay isolated per account and storage events are scoped', () => {
  const oldWindow = globalThis.window;
  const oldChannel = globalThis.BroadcastChannel;
  const storage = createStorage();
  const browser = createBrowser(storage);
  globalThis.window = browser;
  globalThis.BroadcastChannel = MockBroadcastChannel;
  const received = [];
  const owner = createPlaybackOwnershipCoordinator({ tabId: 'owner', onRemoteUpdate: (v) => received.push(v) });
  const observer = createPlaybackOwnershipCoordinator({ tabId: 'observer', onRemoteUpdate: (v) => received.push(v) });
  const session = {
    v: 2,
    savedAt: Date.now(),
    queue: [{ uid: 'q1', track: { master_track_id: 5, title: 'Track' } }],
    currentUid: 'q1',
    activeTrack: { master_track_id: 5, title: 'Track' },
  };
  try {
    owner.setAccount('alice');
    observer.setAccount('bob');
    owner.claimOwnership();
    owner.markDirty();
    owner.writeIfOwner(session);
    browser.dispatchEvent({
      type: 'storage',
      key: getPlaybackSessionKey('alice'),
      newValue: storage.getItem(getPlaybackSessionKey('alice')),
    });
    assert.equal(received.length, 0, 'another account must not receive the snapshot');
    assert.equal(observer.setAccount('bob'), null);
  } finally {
    owner.destroy();
    observer.destroy();
    MockBroadcastChannel.channels.clear();
    globalThis.window = oldWindow;
    globalThis.BroadcastChannel = oldChannel;
  }
});

test('storage-event snapshots must be newer than the account cursor', () => {
  const oldWindow = globalThis.window;
  const oldChannel = globalThis.BroadcastChannel;
  const storage = createStorage();
  globalThis.window = createBrowser(storage);
  globalThis.BroadcastChannel = MockBroadcastChannel;
  const now = Date.now();
  const baseline = {
    queue: [],
    currentUid: null,
    activeTrack: null,
    ownerTabId: 'remote-tab',
    ownerEpoch: 3,
    writeSeq: 5,
  };
  savePlaybackSession('alice', baseline, storage, now);
  const received = [];
  const observer = createPlaybackOwnershipCoordinator({
    tabId: 'local-tab',
    onRemoteUpdate: (snapshot) => received.push(snapshot),
  });
  const eventFor = (writeSeq) => ({
    type: 'storage',
    key: getPlaybackSessionKey('alice'),
    newValue: JSON.stringify({ ...baseline, v: 2, savedAt: now, writeSeq }),
  });
  try {
    observer.setAccount('alice');
    globalThis.window.dispatchEvent(eventFor(4));
    assert.equal(received.length, 0);
    globalThis.window.dispatchEvent(eventFor(6));
    assert.equal(received.length, 1);
    assert.equal(received[0].writeSeq, 6);
  } finally {
    observer.destroy();
    MockBroadcastChannel.channels.clear();
    globalThis.window = oldWindow;
    globalThis.BroadcastChannel = oldChannel;
  }
});
