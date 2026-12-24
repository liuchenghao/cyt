import { call } from './api.js'

export async function batchReport(project,result) {
  let report=result.lastReport
  let error=(result.reportErrors || []).join('；')
  if(result.interrupted&&!result.reportIds?.length)error=error || '运行中断，未取得可导出的完整摘要'
  if(result.interruption)error+=`${error?'；':''}${result.interruption}`
  if(result.reportIds?.length) {
    try { report=await call('ai_report_batch',{request:{project,reportIds:result.reportIds,requestedRounds:result.count,cancelled:result.summary.cancelled || result.interrupted}}) }
    catch(failure){error=`${error}${error?'；':''}批次报告：${failure}`}
  }
  return {report,error}
}

export function showRunReport(view,report,error='') {
  view.show(report?.files || [],report?.directory || '',error)
}
