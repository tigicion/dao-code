import { AsyncLocalStorage } from "node:async_hooks";
/** Associates a durable background launch with the exact tool intent across async dispatch. */
export const toolExecution = new AsyncLocalStorage<{
    scope: string;
    id: string;
}>();
/** 同一条助手消息里的一批工具调用;这批调用启动的后台任务记为同一批。 */
export const toolBatch = new AsyncLocalStorage<string>();
