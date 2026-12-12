/**
 * Tests of the upload paths of LargeFileHelper: the direct one, and the fallback to
 * sending the content to the server when direct addressing is not on the table.
 */
import LargeFileHelper from './large-file.js';
import CommError from './comm-error.js';

// --- the transport -------------------------------------------------------------

let routes; // [{match(method,url), reply(method,url)}]
let sent; // every request, in order

class FakeXHR {
  constructor() {
    this.upload = {};
    this.headers = {};
    this.readyState = 1;
    this.status = 0;
  }
  open(method, url) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name, value) {
    this.headers[name] = value;
  }
  send(body) {
    const record = { method: this.method, url: this.url, headers: { ...this.headers }, body, xhr: this };
    sent.push(record);

    const route = routes.find(r => r.match(this.method, this.url));
    const reply = route ? (typeof route.reply === 'function' ? route.reply(this.method, this.url, record) : route.reply) : null;
    if (route && reply === null) {
      // A request which is never answered: only a cancel can end it.
      return;
    }
    if (!route) {
      // Nothing matched: an unexpected request is a failure, not a silent success.
      this.status = 500;
      this.responseText = JSON.stringify({ ctrl: { code: 500, text: 'no route for ' + this.method + ' ' + this.url } });
    } else if (reply) {
      this.status = reply.status;
      this.responseText = reply.body === undefined ? '' : JSON.stringify(reply.body);
      this.readyState = 4;
    }
    this.response = this.responseText;

    // A browser reports progress on the body it is sending; the fake does the same when
    // a route asks for it, which is the only way to test where progress comes from.
    if (reply && reply.progress && this.upload && this.upload.onprogress) {
      this.upload.onprogress({ lengthComputable: true, loaded: reply.progress[0], total: reply.progress[1] });
    }

    setTimeout(() => {
      if (this.onload) this.onload.call(this);
    }, 0);
  }
  abort() {
    this.aborted = true;
    setTimeout(() => {
      if (this.onabort) this.onabort.call(this);
    }, 0);
  }
}

const ctrl = (code, params, text) => ({ ctrl: { code, text: text || '', params } });

const helper = () => {
  const tinode = {
    _apiKey: 'key',
    _secure: false,
    _host: 'localhost:6060',
    getAuthToken: () => ({ token: 'tok' }),
    getNextUniqueId: () => '42',
    logger: () => {}
  };
  return new LargeFileHelper(tinode, '0');
};

const isMode = mode => (method, url) => method === 'POST' && url.includes('mode=' + mode);

beforeEach(() => {
  sent = [];
  LargeFileHelper.setNetworkProvider(FakeXHR);
});

// --- the direct path -----------------------------------------------------------

test('a server which offers an address takes the upload off it', async () => {
  routes = [
    { match: isMode('direct'), reply: { status: 200, body: ctrl(200, { url: 'http://storage.test/b/k?sig=1', method: 'PUT', fid: 'usF1', headers: { 'Content-Type': 'image/jpeg' }, expires: 'later' }) } },
    { match: (m, u) => m === 'PUT' && u.startsWith('http://storage.test/'), reply: { status: 200, body: '' } },
    { match: isMode('complete'), reply: { status: 200, body: ctrl(200, { url: '/v0/file/s/usF1.jpg', size: 4 }) } }
  ];

  const url = await helper().upload(new Blob([1, 2, 3, 4], { type: 'image/jpeg' }), null);

  expect(url).toBe('/v0/file/s/usF1.jpg');
  // The order is the protocol: ask, put, finalize.
  expect(sent.map(r => r.method + ' ' + r.url.split('?')[0])).toEqual([
    'POST http://localhost:6060/v0/file/u/',
    'PUT http://storage.test/b/k',
    'POST http://localhost:6060/v0/file/u/'
  ]);
  // The content went to the storage, not to the server.
  expect(sent[1].body).toBeInstanceOf(Blob);
  expect(sent.some(r => r.body instanceof FormData)).toBe(false);
});

test('the size and the type are declared so the server can sign them', async () => {
  routes = [
    { match: isMode('direct'), reply: { status: 200, body: ctrl(200, { url: 'http://storage.test/b/k', method: 'PUT', fid: 'usF1', headers: { 'Content-Type': 'image/png' } }) } },
    { match: (m, u) => m === 'PUT', reply: { status: 200, body: '' } },
    { match: isMode('complete'), reply: { status: 200, body: ctrl(200, { url: '/v0/file/s/usF1.png' }) } }
  ];

  await helper().upload(new Blob([1, 2, 3], { type: 'image/png' }), 'me');

  const ask = new URL(sent[0].url).searchParams;
  expect(ask.get('mode')).toBe('direct');
  expect(ask.get('size')).toBe('3');
  expect(ask.get('mime')).toBe('image/png');
  expect(ask.get('topic')).toBe('me');
  // The server authenticated the request with the same headers as an upload.
  expect(sent[0].headers['X-Tinode-APIKey']).toBe('key');
  expect(sent[0].headers['X-Tinode-Auth']).toBe('Token tok');
});

test('the PUT carries the signed headers, and no hand-written length', async () => {
  routes = [
    {
      match: isMode('direct'),
      reply: {
        status: 200,
        body: ctrl(200, {
          url: 'http://storage.test/b/k', method: 'PUT', fid: 'usF1',
          headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'max-age=86400', 'Content-Length': '7' }
        })
      }
    },
    { match: (m, u) => m === 'PUT', reply: { status: 200, body: '' } },
    { match: isMode('complete'), reply: { status: 200, body: ctrl(200, { url: '/v0/file/s/usF1.mp4' }) } }
  ];

  await helper().upload(new Blob([1, 2, 3, 4, 5, 6, 7], { type: 'video/mp4' }), null);

  expect(sent[1].headers['Content-Type']).toBe('video/mp4');
  expect(sent[1].headers['Cache-Control']).toBe('max-age=86400');
  // A browser sets it from the body; setting it by hand is refused.
  expect(sent[1].headers['Content-Length']).toBeUndefined();
});

test('progress comes from the request which moves the bytes', async () => {
  routes = [
    { match: isMode('direct'), reply: { status: 200, body: ctrl(200, { url: 'http://storage.test/b/k', method: 'PUT', fid: 'usF1', headers: {} }) } },
    // Half of the content reported by the PUT, nothing by the two server requests.
    { match: (m, u) => m === 'PUT', reply: { status: 200, body: '', progress: [1, 2] } },
    { match: isMode('complete'), reply: { status: 200, body: ctrl(200, { url: '/v0/file/s/usF1.jpg' }) } }
  ];

  const seen = [];
  await helper().upload(new Blob([1, 2], { type: 'image/jpeg' }), null, ratio => seen.push(ratio));
  expect(seen).toEqual([0.5]);
});

// --- the fallback --------------------------------------------------------------

test('an older server, which rejects the mode, still gets the content', async () => {
  routes = [
    // Before the mode existed a body-less POST was simply a malformed upload.
    { match: isMode('direct'), reply: { status: 400, body: ctrl(400, null, 'Malformed') } },
    { match: (m, u) => m === 'POST' && !u.includes('mode='), reply: { status: 200, body: ctrl(200, { url: '/v0/file/s/proxied.jpg' }) } }
  ];

  const url = await helper().upload(new Blob([1, 2], { type: 'image/jpeg' }), null);
  expect(url).toBe('/v0/file/s/proxied.jpg');
  expect(sent[1].body).toBeInstanceOf(FormData);
});

test('a server whose storage is its own disk answers 405 and is fallen back on', async () => {
  routes = [
    { match: isMode('direct'), reply: { status: 405, body: ctrl(405, null, 'Method not allowed') } },
    { match: (m, u) => m === 'POST' && !u.includes('mode='), reply: { status: 200, body: ctrl(200, { url: '/v0/file/s/on-disk.jpg' }) } }
  ];

  expect(await helper().upload(new Blob([1], { type: 'image/jpeg' }), null)).toBe('/v0/file/s/on-disk.jpg');
});

test('content with no size to declare is sent the old way', async () => {
  routes = [
    { match: (m, u) => m === 'POST', reply: (m, u) => (u.includes('mode=direct') ? null : { status: 200, body: ctrl(200, { url: '/v0/file/s/x' }) }) }
  ];
  // An answer of null makes the fake reply 500; assert the fallback was reached instead
  // by using a plain object with no size.
  const url = await helper().upload({ type: 'image/jpeg' }, null);
  expect(url).toBe('/v0/file/s/x');
  expect(sent.some(r => r.url.includes('mode=direct'))).toBe(false);
});

// --- what must not fall back ---------------------------------------------------

test('a storage which refuses the content is not retried through the server', async () => {
  routes = [
    { match: isMode('direct'), reply: { status: 200, body: ctrl(200, { url: 'http://storage.test/b/k', method: 'PUT', fid: 'usF1', headers: {} }) } },
    { match: (m, u) => m === 'PUT', reply: { status: 403, body: '' } },
    { match: (m, u) => true, reply: { status: 200, body: ctrl(200, { url: '/v0/file/s/should-not-happen' }) } }
  ];

  await expect(helper().upload(new Blob([1], { type: 'image/jpeg' }), null)).rejects.toBeInstanceOf(CommError);
  expect(sent.map(r => r.method + ' ' + r.url)).toEqual([
    sent[0].method + ' ' + sent[0].url,
    'PUT http://storage.test/b/k'
  ]);
  expect(sent.length).toBe(2);
});

test('a failed finalization is reported, not swallowed', async () => {
  routes = [
    { match: isMode('direct'), reply: { status: 200, body: ctrl(200, { url: 'http://storage.test/b/k', method: 'PUT', fid: 'usF1', headers: {} }) } },
    { match: (m, u) => m === 'PUT', reply: { status: 200, body: '' } },
    // The content arrived but is larger than the limit: the server deletes it and says so.
    { match: isMode('complete'), reply: { status: 413, body: ctrl(413, null, 'too large') } }
  ];

  const failure = await helper().upload(new Blob([1], { type: 'image/jpeg' }), null).then(() => null, e => e);
  expect(failure).toBeInstanceOf(CommError);
  expect(failure.code).toBe(413);
});

test('a cancelled upload rejects instead of hanging', async () => {
  routes = [
    { match: isMode('direct'), reply: { status: 200, body: ctrl(200, { url: 'http://storage.test/b/k', method: 'PUT', fid: 'usF1', headers: {} }) } },
    // The storage never answers: only cancel() can end the upload.
    { match: (m, u) => m === 'PUT', reply: null }
  ];

  const h = helper();
  const promise = h.upload(new Blob([1], { type: 'image/jpeg' }), null).then(() => 'resolved', e => e);
  await new Promise(r => setTimeout(r, 0));
  h.cancel();

  const result = await promise;
  expect(result).toBeInstanceOf(CommError);
  expect(String(result.message)).toMatch(/cancelled/);
});
