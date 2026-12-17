export function modelResponse(session, event = () => {}) {
  const final=[...(session.messages || [])].reverse().find(message=>message.role==='assistant')
  const outputTokens=final?.usage?.output
  const limit=session.outputBudget || session.model?.maxTokens
  event({type:'response',stopReason:final?.stopReason || 'unknown',rawStopReason:final?.rawStopReason || null,reasoningTokens:final?.usage?.reasoning ?? null,outputTokens:outputTokens ?? null,maxOutputTokens:limit ?? null,
    responseChars:session.getLastAssistantText()?.length || 0})
  if(['error','aborted'].includes(final?.stopReason))throw new Error(final.errorMessage || 'AI 请求失败')
  if(final?.stopReason==='length')event({type:'output_limit',reasoningTokens:final?.usage?.reasoning ?? null,outputTokens:outputTokens ?? null,maxOutputTokens:limit ?? null,
    text:`模型输出达到接口长度上限（总输出 ${outputTokens ?? '未知'} Token，其中推理 ${final?.usage?.reasoning ?? '未知'} Token；请求上限 ${limit ?? '未知'}）；正在检查完整性，必要时仅修复一次。`})
  return final
}

export function outputLimitError(session, scope) {
  const final=[...(session.messages || [])].reverse().find(message=>message.role==='assistant')
  const limit=session.outputBudget || session.model?.maxTokens || '未知'
  return new Error(`AI 输出达到长度限制，完整${scope}仍被截断（模型 ${session.model?.id || '未知'}；输出 ${final?.usage?.output ?? '未知'} Token，其中推理 ${final?.usage?.reasoning ?? '未知'} Token；请求上限 ${limit}）。已尝试一次有界修复，未保存不完整内容；请检查接口输出额度或减少单批规格数量。`)
}
