import type { TrashBatchResult, TrashItemResult } from '@luvia/contracts';
import { ApiError } from '@/lib/api';

/** 顺序提交，避免机械盘并发寻道。服务器断联时只把已确认的项目计为成功。 */
export async function runBatches(
  ids: string[], expected: 'trashed' | 'restored',
  post: (batch: string[]) => Promise<TrashBatchResult>,
) {
  const done: TrashItemResult[] = [];
  const problems = new Map<string, string>();
  const limit = 30;
  for (let offset = 0; offset < ids.length; offset += limit) {
    const group = ids.slice(offset, offset + limit);
    try {
      const response = await post(group);
      const byId = new Map(response.items.map(item => [item.id, item]));
      for (const id of group) {
        const result = byId.get(id);
        if (result?.status === expected) done.push(result);
        else problems.set(id, result?.error?.message || '未能确认操作结果，请重试');
      }
    } catch (error) {
      const message = error instanceof ApiError ? error.message : '未能确认操作结果，请检查连接后重试';
      for (const id of ids.slice(offset)) problems.set(id, message);
      break;
    }
  }
  return { done, problems };
}
