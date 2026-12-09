// 連接器：每一種資料來源（資料夾、SVN、Jira……）實作這個介面，掃描流程不用知道來源是哪一種。
import type { Readable } from 'node:stream';

export type FoundFile = {
  /** 來源裡的相對位置，用 / 分隔；同一個來源裡不重複 */
  key: string;
  size: number;
  mtimeMs: number;
};

export interface Connector {
  /** 確認來源連得上；連不上時丟出給管理員看的說明 */
  check(): Promise<void>;
  /** 列出來源裡目前所有的文件 */
  list(): Promise<FoundFile[]>;
  /** 讀取一份文件的內容 */
  open(key: string): Readable;
}
