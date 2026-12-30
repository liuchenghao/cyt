// Installed at document start and updated in place when routes change.
function installNetwork(config) {
  let routes = config.routes ?? config
  window.__tttCaptureErrors=!!config.captureErrors
  if (config.watchErrors && !window.__tttPageErrors) {
    let first = null
    // Observe only uncaught script errors, never resource load events. Avoid
    // copying page data (e.g. a malformed storage value) into the report.
    const record = event => {
      if (event instanceof ErrorEvent && first === null) {
        const name = event.error?.name
        const kind=typeof name === 'string' && /^[A-Za-z]{1,48}Error$/.test(name) ? name : 'Error'
        first=window.__tttCaptureErrors?{name:kind,message:typeof event.error?.message==='string'?event.error.message:String(event.message||kind)}:kind
      }
    }
    window.addEventListener('error', record)
    window.__tttPageErrors = {
      take() { const result = first; first = null; return result },
      stop() { window.removeEventListener('error', record); delete window.__tttPageErrors },
    }
  } else if (!config.watchErrors) window.__tttPageErrors?.stop()
  if (window.__tttNetwork) return window.__tttNetwork.update(routes)
  if (!routes.length) return
  const limit = 1024 * 1024
  let events = []
  window.__tttNetwork = {
    update(next) {
      routes = next
      if (!next.length) events = []
    },
    drain() { return events.splice(0) },
  }
  function emit(event) {
    if (!routes.some(r => r.id === event.id)) return
    if (events.length < 128) events.push(event)
    else if (events.length === 128) events.push({ overflow: true })
  }
  function matches(pattern, url) {
    const target = (pattern.includes('://') ? url.origin : '') + url.pathname + (pattern.includes('?') ? url.search : '')
    const part = pattern.replace(/^\*+|\*+$/g, '')
    if (pattern.startsWith('*')) return pattern.endsWith('*') ? target.includes(part) : target.endsWith(part)
    return pattern.endsWith('*') ? target.startsWith(part) : target === part
  }
  function start(method, rawUrl, body) {
    if (!routes.length) return
    let url
    try { url = new URL(rawUrl, document.baseURI) } catch { return }
    method = String(method || 'GET').toUpperCase()
    for (let i = routes.length - 1; i >= 0; i--) {
      const route = routes[i]
      if (route.method !== method || !matches(route.pattern, url)) continue
      if(route.plan?.native)return
      const id = route.id
      // Capture before any delayed reply. Completion and cy.wait have their own queue.
      const event = { id, started: true }
      if (route.captureUrl) event.url = text(url.href)
      if (route.captureBody) event.requestBody = text(body)
      emit(event)
      let stub = route.mock && (route.branches.find(({ filter }) => {
        const values = url.searchParams.getAll(filter.key)
        const actual = !values.length ? undefined : values.length === 1 ? values[0] : values
        return ((filter.cast ? String(actual) : actual) === filter.value) !== filter.negative
      }) || route)
      if (route.plan) {
        const query = Object.create(null)
        for (const [k,v] of url.searchParams) {
          if (!Object.prototype.hasOwnProperty.call(query,k)) query[k]=v
          else if (Array.isArray(query[k])) query[k].push(v)
          else query[k]=[query[k],v]
        }
        const raw = text(body)
        let parsed = raw
        try { parsed=JSON.parse(raw) } catch {}
        const output=runV5(route.plan,{query,body:parsed},{})
        let error=output.error
        if(output.result?.missing?.length)error='V5 动态响应数组不能含 undefined'
        const reply=output.result?.value
        if (!error && (!output.result?.defined || reply===null || typeof reply!=='object' || Array.isArray(reply)
          || Object.keys(reply).some(k=>!['body','statusCode','delay'].includes(k))
          || !Object.prototype.hasOwnProperty.call(reply,'body')
          || (reply.statusCode!==undefined && (!Number.isInteger(reply.statusCode)||reply.statusCode<200||reply.statusCode>599))
          || (reply.delay!==undefined && (!Number.isInteger(reply.delay)||reply.delay<0||reply.delay>300000)))) error='V5 动态响应格式或状态无效'
        if (error) { emit({id,error}); throw Error(error) }
        stub={status:reply.statusCode??200,body:JSON.stringify(reply.body),delay:reply.delay??0}
      }
      return {
        stub,
        finish(status, requestBody, responseBody) {
          emit({ id, method, url: url.href, status, requestBody, responseBody })
        },
      }
    }
  }
  function text(value) {
    if (value == null) return ''
    if (value instanceof URLSearchParams) value = value.toString()
    return typeof value === 'string' && value.length <= limit && new TextEncoder().encode(value).length <= limit ? value : null
  }
  // Only read a clone. Never consume the application's stream or assert a truncated prefix.
  async function readClone(message) {
    if (!message.body) return ''
    let reader
    try { reader = message.clone().body.getReader() } catch { return null }
    let size = 0, result = ''
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let readable = true
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        try { return readable ? result + decoder.decode() : null } catch { return null }
      }
      size += value.byteLength
      if (size > limit) readable = false
      if (readable) {
        try { result += decoder.decode(value, { stream: true }) } catch { readable = false }
      }
    }
  }
  const fetch = window.fetch
  if (fetch) window.fetch = function(input, init) {
    const request = input instanceof Request ? input : null
    // A Request stream is not synchronously readable. Record it as unavailable,
    // but still allow the completion queue to read its clone asynchronously.
    const hit = start(init?.method || request?.method, request ? request.url : input, init?.body ?? request)
    if (!hit) return fetch.apply(this, arguments)
    const body = request && init?.body == null ? readClone(request).catch(() => null) : text(init?.body)
    const { stub } = hit
    const response = stub ? new Promise((resolve, reject) => {
      setTimeout(() => {
        try {
          const empty = [204, 205, 304].includes(stub.status)
          resolve(new Response(empty ? null : stub.body, { status: stub.status, headers: { 'Content-Type': 'application/json' } }))
        } catch (error) { reject(error) }
      }, stub.delay)
    }) : fetch.apply(this, arguments)
    response.then(res => Promise.all([body, readClone(res)])
      .then(([req, data]) => hit.finish(res.status, req, data)))
      .catch(() => hit.finish(0, null, null))
    return response
  }

  // Keep the native XHR instance so events, responseType and headers on real
  // requests are delivered by the browser, including for non-matching URLs.
  const proto = XMLHttpRequest.prototype
  const { open, send, abort } = proto
  const requests = new WeakMap()
  function reset(xhr) {
    const old = requests.get(xhr)
    if (old?.timer != null) {
      clearTimeout(old.timer)
      old.cancel()
    }
    if (old?.mocked) for (const key of old.mocked) delete xhr[key]
    requests.delete(xhr)
  }
  proto.open = function(method, url) {
    reset(this)
    const result = open.apply(this, arguments)
    requests.set(this, { method, url })
    return result
  }
  proto.abort = function() {
    reset(this)
    return abort.apply(this, arguments)
  }
  proto.send = function(body) {
    const info = requests.get(this)
    const hit = info && start(info.method, info.url, body)
    if (!hit) return send.apply(this, arguments)
    const req = text(body)
    const { stub } = hit
    if (!stub) {
      const done = () => {
        let data = null
        if (!this.responseType || this.responseType === 'text') data = text(this.responseText)
        if (this.responseType === 'json' && this.response !== null) data = text(JSON.stringify(this.response))
        hit.finish(this.status, req, data)
      }
      this.addEventListener('loadend', done, { once: true })
      try { return send.apply(this, arguments) } catch (error) {
        this.removeEventListener('loadend', done)
        hit.finish(0, req, null)
        throw error
      }
    }
    info.cancel = () => hit.finish(0, req, null)
    info.timer = setTimeout(() => {
      info.timer = null
      const data = [204, 205, 304].includes(stub.status) ? '' : stub.body
      const fields = {
        readyState: 4, status: stub.status, statusText: 'OK', responseText: data,
        response: this.responseType === 'json' ? (data ? JSON.parse(data) : null) : data,
        getAllResponseHeaders: () => 'content-type: application/json\r\n',
        getResponseHeader: name => name.toLowerCase() === 'content-type' ? 'application/json' : null,
      }
      info.mocked = Object.keys(fields)
      for (const [key, value] of Object.entries(fields)) Object.defineProperty(this, key, { configurable: true, value })
      hit.finish(stub.status, req, text(data))
      for (const name of ['readystatechange', 'load', 'loadend']) this.dispatchEvent(new Event(name))
    }, stub.delay)
  }
}
