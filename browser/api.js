export async function call(path, query = {}, { signal, body } = {}) {
  const response = await fetch('/api/' + path + '?' + new URLSearchParams(query), {
    signal,
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message), { code: result.code, status: response.status });
  return result;
}

// 目录（县域、产品、口径、用途）在一次页面会话内不变，跨视图复用，避免窄屏弱网重复传输。
let directoryData = null;
export async function loadDirectory(read) {
  if (!directoryData) directoryData = await read('directory');
  return directoryData;
}

// 测试或整包切换时可重置缓存。
export function resetDirectoryCache() { directoryData = null; }

export function submissions() {
  const keys = new Map();
  return async function submit(path, data) {
    const id = JSON.stringify([path, data]);
    const request = keys.get(id) ?? 'desk-' + crypto.randomUUID();
    keys.set(id, request);
    if (keys.size > 40) keys.delete(keys.keys().next().value);
    try {
      const done = await call(path, {}, { body: { request, data } });
      keys.delete(id);
      return done;
    } catch (error) {
      if (error.status >= 400 && error.status < 500) keys.delete(id);
      throw error;
    }
  };
}
