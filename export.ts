import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, realpath, writeFile, access, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join, extname, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable, Writable } from 'node:stream'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

const [input = 'index.html', output = 'resume.pdf'] = process.argv.slice(2)

async function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const candidates = [
    '/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...[process.env.PROGRAMFILES, process.env.LOCALAPPDATA].filter(root => root !== undefined)
      .map(root => join(root, 'Google/Chrome/Application/chrome.exe'))
  ]
  for (const path of candidates) {
    try { await access(path); return path } catch {}
  }
  throw new Error('找不到 Chrome 或 Chromium，请设置 CHROME_PATH 指向浏览器程序。')
}

type Results = {
  'Target.createTarget': { targetId: string }
  'Target.attachToTarget': { sessionId: string }
  'Emulation.setEmulatedMedia': Record<string, never>
  'Page.addScriptToEvaluateOnNewDocument': { identifier: string }
  'Page.navigate': { errorText?: string }
  'Runtime.evaluate': {
    result: { value?: unknown }
    exceptionDetails?: { exception?: { description?: string } }
  }
  'Page.printToPDF': { data: string }
}

type ResponseFrame = {
  id?: number
  result?: unknown
  error?: { message: string }
}

type Params = Record<string, unknown>

// Chrome DevTools Protocol over anonymous pipes. Frames end with a NUL byte.
function connect(child: ChildProcess) {
  const [, , , writer, reader] = child.stdio
  if (!(writer instanceof Writable) || !(reader instanceof Readable)) {
    throw new Error('无法建立浏览器通信管道。')
  }
  const pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()
  let sequence = 0, buffer = ''
  let failure: Error | undefined
  function stop(error: Error) {
    failure = error
    for (const task of pending.values()) task.reject(error)
    pending.clear()
  }
  child.on('error', stop)
  child.on('exit', () => stop(new Error('浏览器提前退出，请检查浏览器日志。')))
  writer.on('error', stop)
  reader.on('error', stop)
  reader.setEncoding('utf8').on('data', (chunk: string) => {
    const frames = (buffer + chunk).split('\0')
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      const message: ResponseFrame = JSON.parse(frame)
      if (message.id === undefined) continue
      const task = pending.get(message.id)
      if (!task) continue
      pending.delete(message.id)
      if (message.error) task.reject(new Error(message.error.message))
      else task.resolve(message.result)
    }
  })
  return <M extends keyof Results>(method: M, params: Params, sessionId?: string) =>
    new Promise<Results[M]>((resolve, reject) => {
      if (failure) return reject(failure)
      const id = ++sequence
      pending.set(id, { resolve: value => resolve(value as Results[M]), reject })
      writer.write(JSON.stringify({id, method, params, sessionId}) + '\0')
    })
}

async function render(child: ChildProcess, url: string): Promise<Buffer> {
  const send = connect(child)
  const {targetId} = await send('Target.createTarget', {url:'about:blank'})
  const {sessionId} = await send('Target.attachToTarget', {targetId, flatten:true})
  const page = <M extends keyof Results>(method: M, params: Params) => send(method, params, sessionId)
  await page('Emulation.setEmulatedMedia', {media:'print'})
  await page('Page.addScriptToEvaluateOnNewDocument', {source:`
    window.__resumeLoaded = new Promise(resolve => addEventListener('load', () => resolve(true), {once:true}))
  `})
  const navigation = await page('Page.navigate', {url})
  if (navigation.errorText) throw new Error(navigation.errorText)
  // Navigation can return before the previous document has been replaced.
  for (;;) {
    const {result} = await page('Runtime.evaluate', {expression:'location.href'})
    if (result.value === url) break
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const ready = await page('Runtime.evaluate', {awaitPromise:true, expression:`
    (async () => {
      await window.__resumeLoaded
      const style = document.createElement('style')
      style.textContent = '@page { size: A4 portrait !important }'
      document.head.append(style)
      await Promise.all(Array.from(document.images, async image => {
        image.loading = 'eager'
        if (image.currentSrc || image.src) await image.decode()
      }))
      await document.fonts.ready
    })()
  `})
  if (ready.exceptionDetails) throw new Error(ready.exceptionDetails.exception?.description || '页面资源加载失败')
  const {data} = await page('Page.printToPDF', {
    printBackground:true, displayHeaderFooter:false, preferCSSPageSize:false,
    paperWidth:210/25.4, paperHeight:297/25.4
  })
  return Buffer.from(data, 'base64')
}

async function main() {
  const file = await realpath(input)
  if (!/\.html?$/i.test(file) || extname(output).toLowerCase() !== '.pdf')
    throw new Error('用法：node export.ts 输入.html 输出.pdf')
  const chrome = await findChrome()
  const profile = await mkdtemp(join(tmpdir(), 'resume-'))
  const child = spawn(chrome, ['--headless','--no-first-run','--disable-background-networking',
    '--remote-debugging-pipe','--user-data-dir=' + profile,'about:blank'],
    {stdio:['ignore','ignore','pipe','pipe','pipe']})
  // Only defer the known desktop probes. Preserve other Chrome diagnostics.
  const startupLogs: string[] = []
  const portalProbe = /dbus\/object_proxy\.cc:\d+\].*\/org\/freedesktop\/portal\/desktop: .*No such interface [“"']org\.freedesktop\.portal\.(Inhibit|Settings|Secret)[”"']/
  const channelNotice = /WARNING:chrome\/app\/chrome_main_linux\.cc:\d+\] Read channel .* from .*\/CHROME_VERSION_EXTRA$/
  if (child.stderr) {
    createInterface({input:child.stderr}).on('line', line => {
      if (portalProbe.test(line) || channelNotice.test(line)) startupLogs.push(line)
      else console.error(line)
    })
  }
  let exported = false
  const closed = once(child, 'close').catch(() => {})
  const timer = setTimeout(() => child.kill('SIGKILL'), 45000)
  try {
    const pdf = await render(child, pathToFileURL(file).href)
    const preview = join(profile, 'preview.pdf')
    await writeFile(preview, pdf)
    const info = spawnSync('pdfinfo', ['-f','1','-l','999999',preview], {
      timeout:5000, encoding:'utf8', env:{...process.env, LC_ALL:'C'}
    })
    const missingPdfInfo = info.error && 'code' in info.error && info.error.code === 'ENOENT'
    const boxes = missingPdfInfo
      ? [...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/g)]
      : [...(info.stdout || '').matchAll(/Page\s+\d+\s+size:\s+([\d.]+) x ([\d.]+) pts/g)]
    if (!boxes.length && missingPdfInfo)
      throw new Error('请安装 Poppler 的 pdfinfo 以检查此 PDF 的纸张尺寸。')
    if (!boxes.length || boxes.some(([,w,h]) => Math.abs(Number(w)-595.28)>2 || Math.abs(Number(h)-841.89)>2))
      throw new Error('无法确认 PDF 为 A4 纵向，未写入文件。')
    // Stage on the same filesystem so the final rename is atomic.
    const staging = await mkdtemp(join(dirname(output), '.resume-'))
    try {
      const next = join(staging, 'resume.pdf')
      await writeFile(next, pdf)
      await rename(next, output)
    } finally {
      await rm(staging, {recursive:true, force:true})
    }
    exported = true
    console.log(`已生成 ${resolve(output)}（A4，${boxes.length} 页）`)
  } finally {
    child.kill()
    await closed
    if (!exported || process.env.CHROME_DEBUG === '1') {
      for (const line of startupLogs) console.error(line)
    }
    clearTimeout(timer)
    await rm(profile, {recursive:true, force:true})
  }
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
