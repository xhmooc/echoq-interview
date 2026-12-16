/* 扫描版 PDF 本地 OCR：
 * 先用 Windows 自带的 PDF 渲染器（Windows.Data.Pdf）把页面转成 PNG，
 * 再交给本地 OCR（Indra ONNX / 系统 OCR）识别成文字。识别全程在本机完成。
 */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const indra = require('./indra');
const written = require('./written');

const RENDER_WIDTH = 1800;
const BATCH_PAGES = 4;

const RENDER_SCRIPT = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$asTaskOp = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
})[0]
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
})[0]
function Await($operation, $resultType) {
  $task = $asTaskOp.MakeGenericMethod($resultType).Invoke($null, @($operation))
  $task.Wait(-1) | Out-Null
  $task.Result
}
function AwaitAction($action) {
  $task = $asTaskAction.Invoke($null, @($action))
  $task.Wait(-1) | Out-Null
}
$pdfPath = $args[0]
$outDir = $args[1]
$width = [uint32]$args[2]
$startPage = [int]$args[3]
$count = [int]$args[4]
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($pdfPath)) ([Windows.Storage.StorageFile])
$doc = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
$total = [int]$doc.PageCount
$end = [Math]::Min($total, $startPage + $count - 1)
$rendered = @()
for ($i = $startPage; $i -le $end; $i++) {
  $page = $doc.GetPage([uint32]($i - 1))
  $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
  $options.BitmapEncoderId = [Windows.Graphics.Imaging.BitmapEncoder]::PngEncoderId
  $options.DestinationWidth = $width
  AwaitAction ($page.RenderToStreamAsync($stream, $options))
  $size = [int]$stream.Size
  $reader = New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt(0))
  $null = Await ($reader.LoadAsync([uint32]$size)) ([uint32])
  $bytes = [byte[]]::new($size)
  $reader.ReadBytes($bytes)
  $reader.Dispose()
  $stream.Dispose()
  $page.Dispose()
  $outFile = Join-Path $outDir ("page-{0:D4}.png" -f $i)
  [IO.File]::WriteAllBytes($outFile, $bytes)
  $rendered += @{ page = $i; file = $outFile }
}
@{ totalPages = $total; rendered = $rendered } | ConvertTo-Json -Depth 5 -Compress
`;

function renderScriptPath() {
  const file = path.join(os.tmpdir(), 'echoq-pdf-render.ps1');
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== RENDER_SCRIPT) {
      fs.writeFileSync(file, RENDER_SCRIPT, 'utf8');
    }
  } catch (err) {
    // 写不进去时下面执行会给出明确错误
  }
  return file;
}

function renderBatch(pdfPath, outDir, startPage, count) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', renderScriptPath(),
      pdfPath,
      outDir,
      String(RENDER_WIDTH),
      String(startPage),
      String(count),
    ], { timeout: 180000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`PDF 页面渲染失败：${String(stderr || err.message).replace(/\s+/g, ' ').slice(0, 200)}`));
        return;
      }
      const line = String(stdout || '').split(/\r?\n/).reverse().find((item) => item.trim().startsWith('{'));
      if (!line) {
        reject(new Error('PDF 页面渲染没有返回结果'));
        return;
      }
      try {
        const data = JSON.parse(line);
        resolve({
          totalPages: Number(data.totalPages) || 0,
          rendered: Array.isArray(data.rendered) ? data.rendered : [],
        });
      } catch (parseErr) {
        reject(new Error('PDF 页面渲染结果解析失败'));
      }
    });
  });
}

async function ocrPage(file, engine) {
  if (engine === 'indra') {
    try {
      return await indra.recognize(file);
    } catch (err) {
      // 模型加载或单页识别失败时退回系统 OCR，避免整份 PDF 直接失败。
      try {
        return await written.localOcr(file);
      } catch (err2) {
        throw new Error(`本地 OCR 识别失败：${err.message} / ${err2.message}`);
      }
    }
  }
  return written.localOcr(file);
}

async function recognize(file, options = {}) {
  const pdfPath = path.resolve(file);
  const engine = options.engine === 'windows' ? 'windows' : 'indra';
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const maxChars = Number(options.maxChars) || 20000;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'echoq-pdf-'));
  const parts = [];
  let total = 0;
  let totalPages = 0;
  let page = 1;

  try {
    while (!totalPages || page <= totalPages) {
      const batch = await renderBatch(pdfPath, dir, page, BATCH_PAGES);
      totalPages = batch.totalPages;
      if (!batch.rendered.length) break;

      for (const item of batch.rendered) {
        onProgress({
          stage: 'ocr',
          page: item.page,
          totalPages,
          text: `正在本地识别 PDF 第 ${item.page} / ${totalPages} 页…`,
        });
        const text = written.tidyOcr(await ocrPage(item.file, engine));
        try { fs.unlinkSync(item.file); } catch (err) { /* 临时文件清理失败不影响结果 */ }
        if (text) {
          parts.push(text);
          total += text.length;
        }
        if (total >= maxChars) break;
      }
      if (total >= maxChars) break;
      page += BATCH_PAGES;
    }

    const merged = parts.join('\n\n').trim();
    if (!merged) {
      throw new Error('没有从 PDF 里识别到文字，请确认扫描件清晰度，或改用 Word / 直接粘贴文字');
    }
    return { text: merged, engine, totalPages };
  } finally {
    try { await fsp.rm(dir, { recursive: true, force: true }); } catch (err) { /* 临时目录清理失败可忽略 */ }
  }
}

module.exports = { recognize };
