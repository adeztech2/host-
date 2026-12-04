import Constants from 'expo-constants';

let token = '';
export const setToken = (value: string) => { token = value; };
const base = String(Constants.expoConfig?.extra?.apiBaseUrl || 'http://localhost:3000/v1').replace(/\/$/, '');

export async function api(path: string, options: { method?: string; body?: any; headers?: Record<string,string>; rawBody?: any; auth?: boolean } = {}) {
  const headers: Record<string,string> = { ...(options.headers || {}) };
  if (options.rawBody === undefined) headers['Content-Type'] = 'application/json';
  if (token && options.auth !== false) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${base}${path}`, { method: options.method || 'GET', headers, body: options.rawBody !== undefined ? options.rawBody : options.body === undefined ? undefined : JSON.stringify(options.body) });
  const text = await response.text(); let payload: any = null; try { payload = text ? JSON.parse(text) : null; } catch { payload = { error: text }; }
  if (!response.ok) throw new Error(payload?.error || `Request failed (${response.status})`);
  return payload;
}
