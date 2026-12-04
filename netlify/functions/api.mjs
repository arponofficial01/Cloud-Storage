// Netlify Functions v2 unified adapter for existing /api/* serverless handlers
import adminAuthHandler from '../../api/admin-auth.js';
import adminUsersHandler from '../../api/admin-users.js';
import geminiHandler from '../../api/gemini.js';
import telegramFileHandler from '../../api/telegram-file.js';
import telegramUploadHandler from '../../api/telegram-upload.js';

const ROUTES = {
  'admin-auth': { handler: adminAuthHandler, rawBody: false },
  'admin-users': { handler: adminUsersHandler, rawBody: false },
  'gemini': { handler: geminiHandler, rawBody: false },
  'telegram-file': { handler: telegramFileHandler, rawBody: false },
  'telegram-upload': { handler: telegramUploadHandler, rawBody: true }
};

export default async (request, context) => {
  const routeName = String(context?.params?.route || '').replace(/\.js$/i, '');
  const entry = ROUTES[routeName];
  if (!entry) {
    return new Response(JSON.stringify({ ok: false, error: `Unknown API route: ${routeName}` }), {
      status: 404,
      headers: { 'content-type': 'application/json' }
    });
  }

  const urlObj = new URL(request.url);
  const headersObj = {};
  for (const [k, v] of request.headers.entries()) {
    headersObj[k.toLowerCase()] = v;
  }

  const queryObj = {};
  for (const [k, v] of urlObj.searchParams.entries()) {
    queryObj[k] = v;
  }

  let parsedBody = undefined;
  let rawBytes = null;
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
    if (entry.rawBody) {
      const ab = await request.arrayBuffer();
      rawBytes = Buffer.from(ab);
    } else {
      const ct = headersObj['content-type'] || '';
      if (ct.includes('application/json')) {
        try {
          parsedBody = await request.json();
        } catch {
          parsedBody = {};
        }
      } else {
        const txt = await request.text();
        try {
          parsedBody = txt ? JSON.parse(txt) : {};
        } catch {
          parsedBody = txt;
        }
      }
    }
  }

  const req = {
    method: request.method,
    url: `${urlObj.pathname}${urlObj.search}`,
    headers: headersObj,
    query: queryObj,
    body: parsedBody,
    async *[Symbol.asyncIterator]() {
      if (rawBytes && rawBytes.length > 0) {
        yield rawBytes;
      }
    }
  };

  let statusCode = 200;
  const resHeaders = new Headers();
  const bodyChunks = [];
  let finished = false;

  const res = {
    setHeader(name, value) {
      if (Array.isArray(value)) {
        resHeaders.delete(name);
        for (const v of value) resHeaders.append(name, String(v));
      } else if (value !== undefined && value !== null) {
        resHeaders.set(name, String(value));
      }
      return res;
    },
    getHeader(name) {
      return resHeaders.get(name);
    },
    writeHead(code, hdrs) {
      statusCode = code;
      if (hdrs && typeof hdrs === 'object') {
        for (const [k, v] of Object.entries(hdrs)) {
          res.setHeader(k, v);
        }
      }
      return res;
    },
    status(code) {
      statusCode = code;
      return res;
    },
    write(chunk) {
      if (chunk !== undefined && chunk !== null) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return true;
    },
    json(data) {
      if (!resHeaders.has('content-type')) {
        resHeaders.set('content-type', 'application/json; charset=utf-8');
      }
      bodyChunks.push(Buffer.from(JSON.stringify(data)));
      finished = true;
      return res;
    },
    send(data) {
      if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
        bodyChunks.push(Buffer.from(data));
      } else if (typeof data === 'object' && data !== null) {
        if (!resHeaders.has('content-type')) {
          resHeaders.set('content-type', 'application/json; charset=utf-8');
        }
        bodyChunks.push(Buffer.from(JSON.stringify(data)));
      } else if (data !== undefined && data !== null) {
        bodyChunks.push(Buffer.from(String(data)));
      }
      finished = true;
      return res;
    },
    end(data) {
      if (data !== undefined && data !== null) {
        bodyChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
      }
      finished = true;
      return res;
    }
  };

  await entry.handler(req, res);

  const finalBody = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : null;
  if (finished || finalBody) {
    return new Response(request.method === 'HEAD' ? null : finalBody, {
      status: statusCode,
      headers: resHeaders
    });
  }
  return new Response(null, { status: statusCode, headers: resHeaders });
};

export const config = {
  path: '/api/:route'
};
