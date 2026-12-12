import Topic from './topic.js';

describe('Topic subscription persistence', () => {
  let topic;
  let db;

  beforeEach(() => {
    const users = {};
    db = {
      updSubscription: jest.fn(),
      remSubscription: jest.fn()
    };
    topic = new Topic('grpTest');
    topic._tinode = {
      _db: db,
      isMe: () => false,
      _cacheGetUser: uid => users[uid],
      _cachePutUser: (uid, user) => {
        users[uid] = user;
      }
    };
    topic._cacheGetUser = topic._tinode._cacheGetUser;
    topic._cachePutUser = topic._tinode._cachePutUser;
  });

  test('a subscription restored from IndexedDB has a user key and is not written back', () => {
    topic._restoreSubscription({topic: 'grpTest', uid: 'usrAlice', updated: new Date()});
    expect(topic._users.usrAlice.user).toBe('usrAlice');
    expect(db.updSubscription).not.toHaveBeenCalled();
  });

  test('persists a received subscriber update', () => {
    const sub = {
      user: 'usrAlice',
      updated: new Date('2026-01-01T00:00:00Z'),
      read: 7
    };

    topic._processMetaSubs([sub]);

    expect(db.updSubscription).toHaveBeenCalledWith('grpTest', 'usrAlice', sub);
    expect(db.remSubscription).not.toHaveBeenCalled();
  });

  test('removes a deleted subscriber from persistent cache', () => {
    topic._processMetaSubs([{
      user: 'usrAlice',
      updated: new Date('2026-01-01T00:00:00Z'),
      deleted: true
    }]);

    expect(db.remSubscription).toHaveBeenCalledWith('grpTest', 'usrAlice');
    expect(db.updSubscription).not.toHaveBeenCalled();
  });
});

describe('Assigning the sequence number to a published message', () => {
  test('does not touch the store when the message had no temporary number', () => {
    const db = {
      remMessages: jest.fn(),
      addMessage: jest.fn()
    };
    const topic = new Topic('grpTest');
    topic._tinode = {
      _db: db,
      isMe: () => false
    };
    // A message published with publishMessage: in the cache, no number yet.
    const pub = {
      topic: 'grpTest',
      from: 'usrMe',
      content: 'hello'
    };
    topic._messages.put(pub);

    topic.swapMessageId(pub, 42);

    // remMessages(topic, undefined) deletes every message of the topic.
    expect(db.remMessages).not.toHaveBeenCalled();
    expect(db.addMessage).toHaveBeenCalledWith(pub);
    expect(pub.seq).toBe(42);
  });

  test('replaces the queued copy when the message had a temporary number', () => {
    const db = {
      remMessages: jest.fn(),
      addMessage: jest.fn()
    };
    const topic = new Topic('grpTest');
    topic._tinode = {
      _db: db,
      isMe: () => false
    };
    const pub = {
      topic: 'grpTest',
      seq: -1,
      from: 'usrMe',
      content: 'hello'
    };
    topic._messages.put(pub);

    topic.swapMessageId(pub, 42);

    expect(db.remMessages).toHaveBeenCalledWith('grpTest', -1);
    expect(pub.seq).toBe(42);
  });
});

describe('History the server no longer has', () => {
  let topic;
  let db;

  beforeEach(() => {
    db = {
      addDelLog: jest.fn(),
      remMessages: jest.fn()
    };
    topic = new Topic('grpTest');
    topic._tinode = {
      _db: db,
      isMe: () => false
    };
    // The client has 1, 2 and 5; it never got 3 and 4.
    topic._messages.put({
      seq: 1
    });
    topic._messages.put({
      seq: 2
    });
    topic._messages.put({
      seq: 5
    });
  });

  test('a gap is reported until the server says the messages are gone', () => {
    expect(topic.msgHasMoreMessages(1, 6, true)).toEqual([{
      low: 3,
      hi: 5
    }]);

    topic.markUnavailable([{
      low: 3,
      hi: 5
    }]);

    expect(topic.msgHasMoreMessages(1, 6, true)).toEqual([]);
    expect(db.addDelLog).toHaveBeenCalledWith('grpTest', 0, [{
      low: 3,
      hi: 5
    }]);
  });

  test('the copies this device has are kept, in a gap and at the edge of a range', () => {
    // The client has 1, 2, 3 and 5: 3 sits inside the missing range.
    topic._messages.put({
      seq: 3
    });
    db.remMessages.mockResolvedValue(undefined);

    topic.markUnavailable([{
      low: 3,
      hi: 5
    }]);

    // Nothing is deleted, here or in the store.
    expect(db.remMessages).not.toHaveBeenCalled();
    const seqs = [];
    topic._messages.forEach(m => seqs.push(m.seq));
    expect(seqs).toEqual([1, 2, 3, 5]);
    expect(topic.msgHasMoreMessages(1, 6, true)).toEqual([]);
  });

  test('a range that covers only part of a gap leaves the rest as a gap', () => {
    // Missing: 4 only (range [4,5)); 3 is still worth asking for.
    topic.markUnavailable([{
      low: 4,
      hi: 5
    }]);
    expect(topic.msgHasMoreMessages(1, 6, true)).toEqual([{
      low: 3,
      hi: 4
    }]);
  });

  test('a single missing sequence is a one-message range', () => {
    topic.markUnavailable([{
      low: 3
    }]);
    expect(db.addDelLog).toHaveBeenCalledWith('grpTest', 0, [{
      low: 3,
      hi: 4
    }]);
    expect(topic.msgHasMoreMessages(1, 6, true)).toEqual([{
      low: 4,
      hi: 5
    }]);
  });
});

describe('Reporting a publish the server refused', () => {
  const makeTopic = (reply) => {
    const topic = new Topic('grpTest');
    let onData = 0;
    topic._tinode = {
      // Any store method the publish path happens to call.
      _db: new Proxy({}, {
        get: (target, key) => {
          if (!(key in target)) target[key] = jest.fn();
          return target[key];
        }
      }),
      isMe: () => false,
      logger: jest.fn(),
      publishMessage: reply
    };
    topic._attached = true;
    topic.onData = () => {
      onData++;
    };
    return [topic, () => onData];
  };

  test('the caller learns that the message was not accepted', async () => {
    const failure = Object.assign(new Error('permission denied (403)'), {
      code: 403
    });
    const [topic] = makeTopic(() => Promise.reject(failure));

    const settled = await topic.publishMessage({
        id: '1',
        content: 'hi'
      })
      .then(() => null, err => err);

    expect(settled).toBe(failure);
  });

  test('the message stays in the store marked as failed', async () => {
    const failure = Object.assign(new Error('no connection (503)'), {
      code: 503
    });
    const [topic, dataCount] = makeTopic(() => Promise.reject(failure));
    const pub = {
      id: '1',
      content: 'hi'
    };

    await topic.publishMessage(pub).catch(() => {});

    expect(pub._sending).toBe(false);
    expect(pub._failed).toBe(true);
    expect(topic._messages.find(pub)).toBeGreaterThanOrEqual(0);
    expect(dataCount()).toBe(1);
  });

  test('a successful publish still resolves with the reply', async () => {
    const ctrl = {
      code: 201,
      ts: new Date(),
      params: {
        seq: 42
      }
    };
    const [topic] = makeTopic(() => Promise.resolve(ctrl));
    // Routing the accepted message into the UI is covered by other tests; here
    // only the contract of the returned promise matters.
    topic._maybeUpdateMessageVersionsCache = jest.fn();
    topic._routeData = jest.fn();
    const pub = {
      id: '1',
      content: 'hi',
      seq: 1
    };

    await expect(topic.publishMessage(pub)).resolves.toBe(ctrl);
    expect(pub.seq).toBe(42);
    expect(pub._failed).toBeFalsy();
  });
});

describe('Consecutive publishes on the same topic', () => {
  // The app sends one message at a time: publish -> reply -> next publish. The local
  // cache (_messages, keyed by seq with unique=true) must hold every message and the
  // store must have all of them, or the UI shows only the last one (each new message
  // overwrote the previous). This reproduces sending three messages in a row.
  const makeTopic = (reply) => {
    const db = {
      addMessage: jest.fn(),
      remMessages: jest.fn(),
      addDelLog: jest.fn(),
      updTopic: jest.fn(),
      readMessages: jest.fn(() => Promise.resolve([])),
      readDelLog: jest.fn(() => Promise.resolve([])),
      updMessageStatus: jest.fn()
    };
    const topic = new Topic('grpTest');
    topic._tinode = {
      _db: db,
      isMe: () => false,
      logger: jest.fn(),
      getCurrentUserID: () => 'usrMe',
      getMeTopic: () => ({ _refreshContact: jest.fn() }),
      // Same shape as Tinode.createMessage: a pub packet without a seq.
      createMessage: (name, data, noEcho) => ({
        id: 'pub' + Math.random().toString(36).slice(2),
        topic: name,
        noecho: !!noEcho,
        content: typeof data == 'string' ? data : data
      }),
      publishMessage: reply,
      note: jest.fn()
    };
    topic._attached = true;
    return topic;
  };
  const replyWith = seqs => {
    let next = 0;
    return () => Promise.resolve({
      code: 200,
      ts: new Date(),
      params: { seq: seqs[next++] }
    });
  };

  test('sending three messages in a row keeps all three', async () => {
    const topic = makeTopic(replyWith([1, 2, 3]));

    await topic.publish('first', true);
    await topic.publish('second', true);
    await topic.publish('third', true);

    const seqs = [];
    topic.messages(m => seqs.push(m.content));
    expect(seqs).toEqual(['first', 'second', 'third']);
    expect(topic.messageCount()).toBe(3);
    expect(topic.maxMsgSeq()).toBe(3);
    // Every message ends up in the store under its server number.
    const stored = topic._tinode._db.addMessage.mock.calls.map(c => c[0].seq);
    expect(stored).toEqual(expect.arrayContaining([1, 2, 3]));
  });

  test('concurrent publishes each keep their place', async () => {
    // No _sending gate in this fork: two publishes can be in flight at once.
    // Every message must survive in the cache and in the store.
    const topic = makeTopic(replyWith([1, 2, 3]));

    await Promise.all([
      topic.publish('a', true),
      topic.publish('b', true),
      topic.publish('c', true)
    ]);

    const seqs = [];
    topic.messages(m => seqs.push(m.content));
    expect(seqs).toEqual(['a', 'b', 'c']);
    expect(topic.maxMsgSeq()).toBe(3);
  });

  test('an existing message in the store is not removed when a new one is sent', async () => {
    const topic = makeTopic(replyWith([2, 3]));
    // The device already kept this message under seq 1.
    await topic._tinode._db.readMessages.mockResolvedValue([{ seq: 1, content: 'old', from: 'usrMe', ts: new Date() }]);
    await topic._loadMessages(topic._tinode._db, {});

    await topic.publish('new', true);

    // remMessages(topic, <finite seq>) deletes by [topic, seq]; a delete of anything
    // other than the temp number of the message being sent would hit real history.
    const deleted = topic._tinode._db.remMessages.mock.calls;
    for (const [name, from] of deleted) {
      expect(name).toBe('grpTest');
      expect(from === undefined || !Number.isFinite(from) || from >= 0xFFFFFFF).toBe(true);
    }
    const seqs = [];
    topic.messages(m => seqs.push(m.content));
    expect(seqs).toEqual(['old', 'new']);
  });

  test('a failed publish leaves the earlier messages in place', async () => {
    const failure = Object.assign(new Error('no connection'), { code: 503 });
    const topic = makeTopic((() => {
      let calls = 0;
      return () => {
        calls++;
        return calls == 1 ? Promise.reject(failure) : Promise.resolve({ code: 200, ts: new Date(), params: { seq: 2 } });
      };
    })());

    await topic.publish('first').catch(() => {});
    await topic.publish('second');

    const seqs = [];
    topic.messages(m => seqs.push(m.content));
    // The failed message stays (marked failed), the new one does not push it out.
    expect(seqs).toContain('first');
    expect(seqs).toContain('second');
    expect(topic.messageCount()).toBe(2);
  });
});

describe('Reading messages stored on this device', () => {
  const topicWith = (rows, withDb = true) => {
    const topic = new Topic('grpTest');
    topic._tinode = { _db: withDb ? { readMessages: jest.fn(() => Promise.resolve(rows)) } : null };
    return topic;
  };

  test('returns the stored page oldest first', async () => {
    const topic = topicWith([{ seq: 3 }, { seq: 1 }, { seq: 2 }]);
    const out = await topic.localMessages({ limit: 5 });
    expect(out.map(m => m.seq)).toEqual([1, 2, 3]);
    expect(topic._tinode._db.readMessages).toHaveBeenCalledWith('grpTest', { limit: 5 });
  });

  test('an older page can be read without subscribing', async () => {
    const topic = topicWith([]);
    await topic.localMessages({ before: 50, limit: 20 });
    expect(topic._tinode._db.readMessages).toHaveBeenCalledWith('grpTest', { before: 50, limit: 20 });
  });

  test('a page size is defaulted', async () => {
    const topic = topicWith([]);
    await topic.localMessages();
    expect(topic._tinode._db.readMessages).toHaveBeenCalledWith('grpTest', { limit: 100 });
  });

  // The store resolves an empty array when persist is off; a summary of a day with no
  // messages must read as "nothing that day", not as a failure.
  test('an absent or empty store is empty, not an error', async () => {
    expect(await topicWith(null).localMessages()).toEqual([]);
    expect(await topicWith([]).localMessages()).toEqual([]);
  });

  test('a missing store rejects instead of hanging', async () => {
    await expect(topicWith(null, false).localMessages()).rejects.toBeInstanceOf(Error);
  });
});
