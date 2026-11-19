import { z } from 'zod'
export const PROTOCOL = 'duet_agent_v1'
const identifier = z.string().min(1).max(256).regex(/^[A-Za-z0-9_.:-]+$/)
export const MessageSchema = z.object({text:z.string().trim().min(1).max(16000).refine(text=>!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)), reply_to:identifier.max(6).optional()}).strict()
export const RequestSchema = z.object({protocol:z.literal(PROTOCOL), request_id:identifier, message:MessageSchema}).strict()
export type AgentRequest = z.infer<typeof RequestSchema>
export interface AgentEvent {
  type:'external_message'; source:'router'; message_id:string; purpose:'answer'|'acknowledgement'|'attention'|'result';
  text:string; request_id?:string; task_id?:string; run_id?:string; session_name?:string;
  status?:string; question_id?:string
}
export function escapeControl(value:string):string {
  return value.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!))
}
export function externalMarkup(event:AgentEvent):string {
  const {type:_type,text,...attrs}=event
  return `<external_message ${Object.entries(attrs).filter(([,v])=>v!==undefined).map(([k,v])=>`${k}="${escapeControl(String(v))}"`).join(' ')}>\n${escapeControl(text)}\n</external_message>`
}
