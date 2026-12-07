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
