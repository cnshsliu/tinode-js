/**
 * @file Utilities for uploading and downloading files.
 *
 * @copyright 2015-2026 Tinode LLC.
 */
'use strict';

import CommError from './comm-error.js';
import {
  isUrlRelative,
  jsonParseHelper
} from './utils.js';

let XHRProvider;

/**
 * Thrown when a direct upload is not on the table — an older server which does not
 * know the mode, a server whose storage is this host's file system, or a blob with no
 * size to declare. The caller falls back to sending the content to the server.
 */
class DirectUnavailable extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'DirectUnavailable';
  }
}

function addURLParam(relUrl, key, value) {
  const url = new URL(relUrl, window.location.origin);
  url.searchParams.append(key, value);
  return url.toString().substring(window.location.origin.length);
}

/**
 * @class LargeFileHelper - utilities for uploading and downloading files out of band.
 * Don't instantiate this class directly. Use {Tinode.getLargeFileHelper} instead.
 * @memberof Tinode
 *
 * @param {Tinode} tinode - the main Tinode object.
 * @param {string} version - protocol version, i.e. '0'.
 */
export default class LargeFileHelper {
  constructor(tinode, version) {
    this._tinode = tinode;
    this._version = version;

    this._apiKey = tinode._apiKey;
    this._authToken = tinode.getAuthToken();

    // Ongoing requests.
    this.xhr = [];
  }

  /** The base of the upload endpoint: <baseUrl>/v<N>/file/u/. */
  #endpoint(baseUrl) {
    let url = `/v${this._version}/file/u/`;
    if (baseUrl) {
      let base = baseUrl;
      if (base.endsWith('/')) {
        // Removing trailing slash.
        base = base.slice(0, -1);
      }
      if (base.startsWith('http://') || base.startsWith('https://')) {
        url = base + url;
      } else {
        throw new Error(`Invalid base URL '${baseUrl}'`);
      }
    }
    return url;
  }

  /**
   * One request to the chat server, answered with a {ctrl}. Resolves for any HTTP
   * answer, including an error, so the caller can decide what an unexpected reply
   * means; rejects only when nothing answered at all.
   */
  #ask(method, url, query) {
    const xhr = new XHRProvider();
    this.xhr.push(xhr);

    let target = url;
    if (query) {
      for (const [key, value] of query) {
        target += (target.includes('?') ? '&' : '?') + encodeURIComponent(key) + '=' + encodeURIComponent(value);
      }
    }

    return new Promise((resolve, reject) => {
      xhr.open(method, target, true);
      xhr.setRequestHeader('X-Tinode-APIKey', this._apiKey);
      if (this._authToken) {
        xhr.setRequestHeader('X-Tinode-Auth', `Token ${this._authToken.token}`);
      }
      xhr.onload = () => {
        let ctrl = null;
        try {
          ctrl = JSON.parse(xhr.responseText, jsonParseHelper).ctrl;
        } catch (err) {
          // An answer which is not a control message: treated as no answer below.
        }
        resolve({ status: xhr.status, ctrl: ctrl || null });
      };
      xhr.onerror = () => reject(new CommError('No response from the server', xhr.status || 503));
      xhr.onabort = () => reject(new CommError('upload cancelled by user', 418));
      xhr.send(null);
    });
  }

  /** Send the content to the address the server signed. */
  #put(location, data, onProgress) {
    const instance = this;
    const xhr = new XHRProvider();
    this.xhr.push(xhr);

    return new Promise((resolve, reject) => {
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) {
          const ratio = e.loaded / e.total;
          if (onProgress) {
            onProgress(ratio);
          }
          if (instance.onProgress) {
            instance.onProgress(ratio);
          }
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
        } else {
          // The content is at the storage or it is not; asking the server to take it
          // as well would store it twice.
          reject(new CommError('the storage refused the content', xhr.status || 500));
        }
      };
      xhr.onerror = () => reject(new CommError('the upload failed', xhr.status || 503));
      xhr.onabort = () => reject(new CommError('upload cancelled by user', 418));

      xhr.open(location.method || 'PUT', location.url, true);
      for (const name of Object.keys(location.headers || {})) {
        // Content-Length is a forbidden header name in a browser: it takes the length
        // from the body, which is the length the address was signed for.
        if (name.toLowerCase() === 'content-length') {
          continue;
        }
        try {
          xhr.setRequestHeader(name, location.headers[name]);
        } catch (err) {
          // A header the transport refuses to set: the storage rejects the upload and
          // the caller sees the failure.
          instance._tinode.logger("WARNING: unable to set a signed header", name);
        }
      }
      xhr.send(data);
    });
  }

  /**
   * Upload to the storage the server names, so the content never crosses the server
   * (PRD R-M2). Throws DirectUnavailable when the option is not on the table.
   */
  async #uploadDirect(url, data, avatarFor, onProgress) {
    const size = data && data.size;
    if (typeof size !== 'number' || size <= 0) {
      throw new DirectUnavailable('the content has no size to declare');
    }
    const mime = (data && data.type) || 'application/octet-stream';

    const query = [
      ['mode', 'direct'],
      ['size', String(size)],
      ['mime', mime],
      ['id', this._tinode.getNextUniqueId()]
    ];
    if (avatarFor) {
      query.push(['topic', avatarFor]);
    }

    const answer = await this.#ask('POST', url, query).catch(() => null);
    const ctrl = answer && answer.ctrl;
    const location = ctrl && ctrl.code >= 200 && ctrl.code < 300 ? ctrl.params : null;
    if (!location || !location.url || !location.fid || location.method !== 'PUT') {
      // The server does not know the mode, or its storage is this server's disk.
      throw new DirectUnavailable(ctrl ? `${ctrl.code} ${ctrl.text}` : 'no answer');
    }

    await this.#put(location, data, onProgress);

    const done = await this.#ask('POST', url, [
      ['mode', 'complete'],
      ['fid', location.fid],
      ['id', this._tinode.getNextUniqueId()]
    ]);
    if (!done.ctrl || done.ctrl.code < 200 || done.ctrl.code >= 300 || !done.ctrl.params || !done.ctrl.params.url) {
      throw new CommError(
        done.ctrl && done.ctrl.text ? done.ctrl.text : 'the upload could not be finalized',
        done.ctrl && done.ctrl.code ? done.ctrl.code : 500
      );
    }
    return done.ctrl;
  }

  /**
   * Start uploading the file to an endpoint at baseUrl.
   *
   * @memberof Tinode.LargeFileHelper#
   *
   * @param {string} baseUrl - base URL of upload server.
   * @param {File|Blob} data - data to upload.
   * @param {string} avatarFor - topic name if the upload represents an avatar.
   * @param {Function} onProgress - callback. Takes one {number} parameter 0..1
   * @param {Function} onSuccess - callback. Called when the file is successfully uploaded.
   * @param {Function} onFailure - callback. Called in case of a failure.
   *
   * @returns {Promise} resolved/rejected when the upload is completed/failed.
   */
  uploadWithBaseUrl(baseUrl, data, avatarFor, onProgress, onSuccess, onFailure) {
    const url = this.#endpoint(baseUrl);

    const attempt = this.#uploadDirect(url, data, avatarFor, onProgress).catch(reason => {
      if (reason instanceof DirectUnavailable) {
        return this.#uploadProxied(url, data, avatarFor, onProgress);
      }
      throw reason;
    });

    return attempt.then(
      ctrl => {
        if (onSuccess) {
          onSuccess(ctrl);
        }
        return ctrl.params.url;
      },
      err => {
        if (onFailure) {
          onFailure(err && err.code ? { code: err.code, text: err.message } : null);
        }
        throw err;
      }
    );
  }

  /** Upload with the content in the request, as before direct addressing existed. */
  #uploadProxied(url, data, avatarFor, onProgress) {
    const instance = this;
    const xhr = new XHRProvider();
    this.xhr.push(xhr);

    xhr.open('POST', url, true);
    xhr.setRequestHeader('X-Tinode-APIKey', this._apiKey);
    if (this._authToken) {
      xhr.setRequestHeader('X-Tinode-Auth', `Token ${this._authToken.token}`);
    }

    return new Promise((resolve, reject) => {
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) {
          const ratio = e.loaded / e.total;
          if (onProgress) {
            onProgress(ratio);
          }
          if (this.onProgress) {
            this.onProgress(ratio);
          }
        }
      };

      xhr.onload = function() {
        let pkt;
        try {
          pkt = JSON.parse(this.response, jsonParseHelper);
        } catch (err) {
          instance._tinode.logger("ERROR: Invalid server response in LargeFileHelper", this.response);
          pkt = {
            ctrl: {
              code: this.status,
              text: this.statusText
            }
          };
        }

        const url = pkt.ctrl && pkt.ctrl.params ? pkt.ctrl.params.url : null;
        if (this.status >= 200 && this.status < 300 && url) {
          resolve(pkt.ctrl);
        } else if (this.status >= 400) {
          reject(new CommError(pkt.ctrl.text, pkt.ctrl.code));
        } else {
          // Neither a success nor a server error: a redirect, an empty reply, a
          // success without a file URL. Reject: a promise left pending hangs the
          // caller forever, and the server has already stored the file anyway.
          instance._tinode.logger("ERROR: Unexpected server response status", this.status, this.response);
          reject(new CommError(this.status ? "Unexpected server response" : "No response from the server", this.status || 500));
        }
      };

      xhr.onerror = function(e) {
        reject(e || new Error("failed"));
      };

      xhr.onabort = function(e) {
        reject(new Error("upload cancelled by user"));
      };

      try {
        const form = new FormData();
        form.append('file', data);
        form.set('id', this._tinode.getNextUniqueId());
        if (avatarFor) {
          form.set('topic', avatarFor);
        }
        xhr.send(form);
      } catch (err) {
        reject(err);
      }
    });
  }
  /**
   * Start uploading the file to default endpoint.
   *
   * @memberof Tinode.LargeFileHelper#
   *
   * @param {File|Blob} data - data to upload.
   * @param {string} avatarFor - topic name if the upload represents an avatar.
   * @param {Function} onProgress - callback. Takes one {number} parameter 0..1
   * @param {Function} onSuccess - callback. Called when the file is successfully uploaded.
   * @param {Function} onFailure - callback. Called in case of a failure.
   *
   * @returns {Promise} resolved/rejected when the upload is completed/failed.
   */
  upload(data, avatarFor, onProgress, onSuccess, onFailure) {
    const baseUrl = (this._tinode._secure ? 'https://' : 'http://') + this._tinode._host;
    return this.uploadWithBaseUrl(baseUrl, data, avatarFor, onProgress, onSuccess, onFailure);
  }
  /**
   * Download the file from a given URL using GET request. This method works with the Tinode server only.
   *
   * @memberof Tinode.LargeFileHelper#
   *
   * @param {string} relativeUrl - URL to download the file from. Must be relative url, i.e. must not contain the host.
   * @param {string=} filename - file name to use for the downloaded file.
   *
   * @returns {Promise} resolved/rejected when the download is completed/failed.
   */
  download(relativeUrl, filename, mimetype, onProgress, onError) {
    if (!isUrlRelative(relativeUrl)) {
      // As a security measure refuse to download from an absolute URL.
      if (onError) {
        onError(`The URL '${relativeUrl}' must be relative, not absolute`);
      }
      return;
    }
    if (!this._authToken) {
      if (onError) {
        onError("Must authenticate first");
      }
      return;
    }
    const instance = this;

    const xhr = new XHRProvider();
    this.xhr.push(xhr);

    // Add '&asatt=1' to URL to request 'Content-Disposition: attachment' response header.
    relativeUrl = addURLParam(relativeUrl, 'asatt', '1');

    // Get data as blob (stored by the browser as a temporary file).
    xhr.open('GET', relativeUrl, true);
    xhr.setRequestHeader('X-Tinode-APIKey', this._apiKey);
    xhr.setRequestHeader('X-Tinode-Auth', 'Token ' + this._authToken.token);
    xhr.responseType = 'blob';

    xhr.onprogress = function(e) {
      if (onProgress) {
        // Passing e.loaded instead of e.loaded/e.total because e.total
        // is always 0 with gzip compression enabled by the server.
        onProgress(e.loaded);
      }
    };

    let toResolve = null;
    let toReject = null;

    const result = new Promise((resolve, reject) => {
      toResolve = resolve;
      toReject = reject;
    });

    // The blob needs to be saved as file. There is no known way to
    // save the blob as file other than to fake a click on an <a href... download=...>.
    xhr.onload = function() {
      if (this.status == 200) {
        const link = document.createElement('a');
        // URL.createObjectURL is not available in non-browser environment. This call will fail.
        link.href = window.URL.createObjectURL(new Blob([this.response], {
          type: mimetype
        }));
        link.style.display = 'none';
        link.setAttribute('download', filename);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(link.href);
        if (toResolve) {
          toResolve();
        }
      } else if (this.status >= 400 && toReject) {
        // The this.responseText is undefined, must use this.response which is a blob.
        // Need to convert this.response to JSON. The blob can only be accessed by the
        // FileReader.
        const reader = new FileReader();
        reader.onload = function() {
          try {
            const pkt = JSON.parse(this.result, jsonParseHelper);
            toReject(new CommError(pkt.ctrl.text, pkt.ctrl.code));
          } catch (err) {
            instance._tinode.logger("ERROR: Invalid server response in LargeFileHelper", this.result);
            toReject(err);
          }
        };
        reader.readAsText(this.response);
      } else if (this.status < 400 && toReject) {
        // Same as on upload: an unexpected status must settle the promise.
        toReject(new CommError(this.status ? "Unexpected server response" : "No response from the server", this.status || 500));
      }
    };

    xhr.onerror = function(e) {
      if (toReject) {
        toReject(new Error("failed"));
      }
      if (onError) {
        onError(e);
      }
    };

    xhr.onabort = function() {
      if (toReject) {
        toReject(null);
      }
    };

    try {
      xhr.send();
    } catch (err) {
      if (toReject) {
        toReject(err);
      }
      if (onError) {
        onError(err);
      }
    }

    return result;
  }
  /**
   * Try to cancel all ongoing uploads or downloads.
   * @memberof Tinode.LargeFileHelper#
   */
  cancel() {
    this.xhr.forEach(req => {
      if (req.readyState < 4) {
        req.abort();
      }
    });
  }
  /**
   * To use LargeFileHelper in a non browser context, supply XMLHttpRequest provider.
   * @static
   * @memberof LargeFileHelper
   * @param {Object} xhrProvider - XMLHttpRequest provider, e.g. for node <code>require('xhr')</code>.
   */
  static setNetworkProvider(xhrProvider) {
    XHRProvider = xhrProvider;
  }
}
