import { guard } from './state.js';
import { apiConfig } from './config.js';
import { callModel } from './relay.js';

export async function ask(job, kind, prompt, body, options) {
    options = options || {};
    const conn = job.connections ? job.connections[kind] : apiConfig(kind);
    await guard(job);
    const budget = job.deadline - Date.now();
    const seconds = Math.max(1, Math.min((options.timeout || conn.timeout) * 1000, budget) / 1000);
    const result = await Promise.race([
        callModel(conn, prompt, body, {
            timeout: seconds,
            signal: job.signal,
            maxTokens: options.maxTokens || (kind === 'coord' ? 1200 : 1800),
            temperature: ['chime', 'rain'].includes(kind) ? 0.95 : kind === 'reply' ? 0.85 : 0.6,
            allowPartial: options.allowPartial,
            missing: kind === 'reply' ? '请先配置帮答模型' : kind === 'rain' ? '请在捣蛋叽页配置写手模型和中转地址' : kind === 'chat' ? '请先配置弹幕叽的聊天模型' : kind === 'coord' ? '弹幕叽 API 地址或模型未配置' : '空投叽 API 地址或模型未配置',
        }),
        job.cancelPromise,
    ]);
    await guard(job);
    return result;
}
