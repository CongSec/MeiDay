/**
 * 异步限时工具：给「不能被网络拖住」的收尾流程设硬上限。
 *
 * 为什么需要：登出前的收尾（通知服务器、把未落盘的变更写回 OSS）里，浏览器端的
 * OSS 请求（aws4fetch 直连 fetch）没有超时兜底，服务器/网络不可达时会一直挂着；
 * 若用 await 直接等它，用户点「退出」就会一直没有反应。用 waitAtMost 给整段收尾
 * 一个硬上限，到点直接放弃，保证交互固定时长。
 */

/**
 * 等 promise 最多 ms 毫秒：按时结束返回其结果，超时返回 undefined。
 * 永不 reject —— 调用方（登出等）必须能继续走下去，不能因为收尾失败/超时被卡住。
 */
export function waitAtMost<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(undefined)
    }, ms)
    const done = (v: T | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(v)
    }
    p.then(done, () => done(undefined))
  })
}
