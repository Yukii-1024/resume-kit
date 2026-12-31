# A4 简历模板

[![设计来源 suzmii/resume-template](https://img.shields.io/badge/Design%20from-suzmii%2Fresume--template-5a67d8?logo=github)](https://github.com/suzmii/resume-template)

简历排版参考了 [suzmii/resume-template](https://github.com/suzmii/resume-template)，方格纸背景沿用该项目的 [paper-background.png](https://github.com/suzmii/resume-template/blob/996dad94fbf7a77db2ffa4ba206617856dd63a88/assets/styles/paper-background.png)。

直接编辑 `index.html` 中的示例内容，在 `style.css` 中调整配色、排版和打印边距。保留同目录的 `assets/paper-background.png` 方格纸背景和照片文件，用浏览器打开 `index.html` 即可预览。模板是纯 HTML 和 CSS，不包含 JavaScript。

## 个人照片

将照片放在 `index.html` 同一目录，把 `src="photo-placeholder.svg"` 改为实际文件名，例如 `src="photo.jpg"`。右上角照片的打印尺寸为 25 × 35 mm，图片会等比裁切。无需照片时删除整行 `<img class="photo" ...>`。

## 生成 PDF

在项目根目录执行

```sh
make run
```

每次运行都会重新渲染模板。首次生成 `resume.pdf`，之后在新 PDF 通过 A4 尺寸检查后替换旧文件。内容超过一页时自动分页。

## 运行环境

- Make、支持直接运行 TypeScript 的 Node.js（本机测试版本为 26.15.1）和 Chrome 或 Chromium。无需安装 npm 包。
- 可设置环境变量 `CHROME_PATH` 指定浏览器可执行文件。
- 转换器优先使用 Poppler 的 `pdfinfo` 检查纸张尺寸。未安装时尝试读取 PDF 中的 MediaBox，无法确认时会提示安装。

也可以直接运行转换器，指定输入和输出文件。已有的目标 PDF 将被更新。

```sh
node export.ts index.html resume.pdf
```


导出成功时，转换器会省略 Chrome 的版本通道提示和桌面门户 Inhibit、Settings、Secret 接口缺失的日志。导出失败时会显示这些日志，也可以运行 `CHROME_DEBUG=1 make run` 查看。
