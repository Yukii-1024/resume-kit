import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm, realpath, writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join, extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'

const [input = 'index.html', output = 'resume.pdf'] = process.argv.slice(2)

async function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const candidates = [
    '/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ...[process.env.PROGRAMFILES, process.env.LOCALAPPDATA].filter(Boolean)
      .map(root => join(root, 'Google/Chrome/Application/chrome.exe'))
  ]
  for (const path of candidates) {
    try { await access(path); return path } catch {}
  }
  throw new Error('找不到 Chrome 或 Chromium，请设置 CHROME_PATH 指向浏览器程序。')
}

// Chrome DevTools Protocol over anonymous pipes. Frames end with a NUL byte.
function connect(child) {
  const pending = new Map()
  let sequence = 0, buffer = '', failure
  function stop(error) {
    failure = error
    for (const task of pending.values()) task.reject(error)
    pending.clear()
  }
  child.on('error', stop)
  child.on('exit', () => stop(new Error('浏览器提前退出，请检查浏览器日志。')))
  child.stdio[3].on('error', stop)
  child.stdio[4].on('error', stop)
  child.stdio[4].setEncoding('utf8').on('data', chunk => {
    const frames = (buffer + chunk).split('\0')
    buffer = frames.pop()
    for (const frame of frames) {
      const message = JSON.parse(frame)
      const task = pending.get(message.id)
      if (!task) continue
      pending.delete(message.id)
      if (message.error) task.reject(new Error(message.error.message))
      else task.resolve(message.result)
    }
  })
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (failure) return reject(failure)
    const id = ++sequence
    pending.set(id, {resolve, reject})
    child.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + '\0')
  })
}

async function render(child, url) {
  const send = connect(child)
  const {targetId} = await send('Target.createTarget', {url:'about:blank'})
  const {sessionId} = await send('Target.attachToTarget', {targetId, flatten:true})
  const page = (method, params) => send(method, params, sessionId)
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
    throw new Error('用法：node export.mjs 输入.html 输出.pdf')
  const chrome = await findChrome()
  const profile = await mkdtemp(join(tmpdir(), 'resume-'))
  const child = spawn(chrome, ['--headless','--no-first-run','--disable-background-networking',
    '--remote-debugging-pipe','--user-data-dir=' + profile,'about:blank'],
    {stdio:['ignore','ignore','inherit','pipe','pipe']})
  const closed = once(child, 'close').catch(() => {})
  const timer = setTimeout(() => child.kill('SIGKILL'), 45000)
  try {
    const pdf = await render(child, pathToFileURL(file).href)
    const preview = join(profile, 'preview.pdf')
    await writeFile(preview, pdf)
    const info = spawnSync('pdfinfo', ['-f','1','-l','999999',preview], {
      timeout:5000, encoding:'utf8', env:{...process.env, LC_ALL:'C'}
    })
    const boxes = info.error?.code === 'ENOENT'
      ? [...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/g)]
      : [...(info.stdout || '').matchAll(/Page\s+\d+\s+size:\s+([\d.]+) x ([\d.]+) pts/g)]
    if (!boxes.length && info.error?.code === 'ENOENT')
      throw new Error('请安装 Poppler 的 pdfinfo 以检查此 PDF 的纸张尺寸。')
    if (!boxes.length || boxes.some(([,w,h]) => Math.abs(w-595.28)>2 || Math.abs(h-841.89)>2))
      throw new Error('无法确认 PDF 为 A4 纵向，未写入文件。')
    await writeFile(output, pdf, {flag:'wx'})
    console.log(`已生成 ${resolve(output)}（A4，${boxes.length} 页）`)
  } finally {
    child.kill()
    await closed
    clearTimeout(timer)
    await rm(profile, {recursive:true, force:true})
  }
}
main().catch(error => {
  console.error(error.code === 'EEXIST' ? '输出文件已存在，请换一个文件名。' : error.message)
  process.exitCode = 1
})
