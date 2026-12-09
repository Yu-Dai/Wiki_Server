// 帳號：註冊、管理員審核、登入。資料在 users.json 與 logins.json。
//
// - 第一個註冊的人直接成為管理員並啟用，之後的人要等管理員核准。
// - 密碼只存 scrypt 雜湊。登入後發一組隨機憑證，伺服器只存它的 SHA-256。
// - 手動加帳號：在 users.json 加一筆 status 為 "active"、password 為 null 的資料，
//   那個人第一次登入時輸入的密碼就會成為他的密碼。
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { JsonStore } from './store.ts';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

const USERS_FILE = 'users.json';
const LOGINS_FILE = 'logins.json';
const SETTINGS_FILE = 'settings.json';
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const TOKEN_BYTES = 32;
const LOGIN_DAYS = 30;
const MS_PER_DAY = 86_400_000;
const PASSWORD_MIN_CHARS = 8;
const PASSWORD_MAX_CHARS = 200;
const NAME_MAX_CHARS = 40;
const ACCOUNT_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;

export type Role = 'admin' | 'user';
export type Status = 'pending' | 'active' | 'rejected';
export type User = {
  account: string;
  name: string;
  department: string;
  role: Role;
  status: Status;
  /** scrypt 雜湊；null 表示還沒設密碼（手動加的帳號），第一次登入時設定 */
  password: string | null;
  createdAt: string;
};
export type PublicUser = Omit<User, 'password'>;
type UsersFile = { users: User[] };
type LoginsFile = { logins: { tokenHash: string; account: string; expiresAt: string }[] };
type SettingsFile = { departments: string[] };

/** 可以直接顯示給使用者看的錯誤。 */
export class AccountError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const publicUser = ({ password: _password, ...rest }: User): PublicUser => rest;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await scryptAsync(password, salt, KEY_BYTES);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, keyHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function checkPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_CHARS || password.length > PASSWORD_MAX_CHARS) {
    throw new AccountError('password', `密碼要 ${PASSWORD_MIN_CHARS} 到 ${PASSWORD_MAX_CHARS} 個字。`);
  }
  return password;
}

function checkText(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > NAME_MAX_CHARS || /[\r\n]/.test(text)) throw new AccountError('field', `${label}必填，最多 ${NAME_MAX_CHARS} 個字。`);
  return text;
}

export class Accounts {
  private readonly store: JsonStore;
  private readonly now: () => Date;

  constructor(store: JsonStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  private users(): User[] {
    return this.store.read<UsersFile>(USERS_FILE, { users: [] }).users;
  }

  departments(): string[] {
    return this.store.read<SettingsFile>(SETTINGS_FILE, { departments: [] }).departments;
  }

  /** 管理員設定可選的部門清單。 */
  async setDepartments(list: unknown): Promise<string[]> {
    if (!Array.isArray(list)) throw new AccountError('field', '部門清單必須是陣列。');
    const departments = [...new Set(list.map((d) => checkText(d, '部門')))];
    await this.store.update<SettingsFile, void>(SETTINGS_FILE, { departments: [] }, (current) => ({ value: { ...current, departments }, result: undefined }));
    return departments;
  }

  find(account: string): User | undefined {
    return this.users().find((u) => u.account === account);
  }

  list(): PublicUser[] {
    return this.users().map(publicUser);
  }

  /** 還沒有任何帳號時，第一個註冊的人會成為管理員。 */
  isEmpty(): boolean {
    return this.users().length === 0;
  }

  async register(input: { account?: unknown; name?: unknown; department?: unknown; password?: unknown }): Promise<PublicUser> {
    const account = typeof input.account === 'string' ? input.account.trim().toLowerCase() : '';
    if (!ACCOUNT_RE.test(account)) throw new AccountError('account', '帳號要 2 到 32 個字，只能用小寫英文、數字、句點、底線、連字號，開頭是英文或數字。');
    const name = checkText(input.name, '姓名');
    const department = checkText(input.department, '部門');
    const password = await hashPassword(checkPassword(input.password));
    const known = this.departments();
    const user = await this.store.update<UsersFile, User>(USERS_FILE, { users: [] }, (current) => {
      if (current.users.some((u) => u.account === account)) throw new AccountError('taken', `帳號「${account}」已經有人使用，換一個帳號。`);
      const first = current.users.length === 0;
      if (!first && known.length > 0 && !known.includes(department)) throw new AccountError('department', `部門要從清單裡選：${known.join('、')}。`);
      const created: User = { account, name, department, role: first ? 'admin' : 'user', status: first ? 'active' : 'pending', password, createdAt: this.now().toISOString() };
      return { value: { users: [...current.users, created] }, result: created };
    });
    if (!known.includes(department)) await this.setDepartments([...known, department]);
    return publicUser(user);
  }

  /** 登入成功回傳憑證（只有這一次看得到）與使用者。 */
  async login(accountInput: unknown, passwordInput: unknown): Promise<{ token: string; user: PublicUser }> {
    const account = typeof accountInput === 'string' ? accountInput.trim().toLowerCase() : '';
    const password = typeof passwordInput === 'string' ? passwordInput : '';
    const wrong = new AccountError('login', '帳號或密碼不對。');
    const user = this.find(account);
    if (!user) throw wrong;
    if (user.password === null) {
      if (user.status !== 'active') throw wrong;
      const hashed = await hashPassword(checkPassword(password));
      await this.store.update<UsersFile, void>(USERS_FILE, { users: [] }, (current) => ({
        value: { users: current.users.map((u) => (u.account === account && u.password === null ? { ...u, password: hashed } : u)) },
        result: undefined,
      }));
    } else if (!(await verifyPassword(password, user.password))) {
      throw wrong;
    }
    if (user.status === 'pending') throw new AccountError('pending', '帳號還在等管理員審核，核准後才能登入。');
    if (user.status === 'rejected') throw new AccountError('rejected', '這個帳號的申請沒有通過。有疑問請聯絡管理員。');

    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    const nowMs = this.now().getTime();
    await this.store.update<LoginsFile, void>(LOGINS_FILE, { logins: [] }, (current) => ({
      value: { logins: [...current.logins.filter((l) => Date.parse(l.expiresAt) > nowMs), { tokenHash: sha256(token), account, expiresAt: new Date(nowMs + LOGIN_DAYS * MS_PER_DAY).toISOString() }] },
      result: undefined,
    }));
    return { token, user: publicUser(user) };
  }

  /** 憑證對應的使用者；憑證無效、過期，或帳號已不是啟用狀態時回傳 null。 */
  authenticate(token: string | undefined): PublicUser | null {
    if (!token) return null;
    const hash = sha256(token);
    const login = this.store.read<LoginsFile>(LOGINS_FILE, { logins: [] }).logins.find((l) => l.tokenHash === hash);
    if (!login || Date.parse(login.expiresAt) <= this.now().getTime()) return null;
    const user = this.find(login.account);
    return user && user.status === 'active' ? publicUser(user) : null;
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    const hash = sha256(token);
    await this.store.update<LoginsFile, void>(LOGINS_FILE, { logins: [] }, (current) => ({ value: { logins: current.logins.filter((l) => l.tokenHash !== hash) }, result: undefined }));
  }

  /** 管理員核准或拒絕申請中的帳號。 */
  async review(account: string, decision: 'approve' | 'reject'): Promise<PublicUser> {
    return this.store.update<UsersFile, PublicUser>(USERS_FILE, { users: [] }, (current) => {
      const user = current.users.find((u) => u.account === account);
      if (!user) throw new AccountError('missing', `沒有「${account}」這個帳號。`);
      if (user.status !== 'pending') throw new AccountError('state', `「${account}」不是等待審核的狀態，目前是 ${user.status}。`);
      const updated: User = { ...user, status: decision === 'approve' ? 'active' : 'rejected' };
      return { value: { users: current.users.map((u) => (u.account === account ? updated : u)) }, result: publicUser(updated) };
    });
  }
}
