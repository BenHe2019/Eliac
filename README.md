# Eliac · Chrome 扩展

陪你一页页读懂课件。导入课件、考题和论文，自动整理导图和考点，逐页提问，再整理成笔记。

- **用你自己的 AI**：自己填接口地址、API Key 和模型。
- **没有服务器**：科目、素材、导图和笔记都存在你自己的 Chrome 里。
- 自带一个「线性代数」示例科目，不填 API 也能看。

## 在线示例

**👉 [打开在线示例](https://eliac-v7desssg0q8.qoder.zone)**：不用安装，不用登录，也不用填 API。

在线示例是网页版，和本仓库的扩展是两个版本，数据不互通：

| | 在线示例 | Chrome 扩展（本仓库） |
| --- | --- | --- |
| AI | 固定使用 DeepSeek-Flash | 自己填 API 和模型 |
| 次数 | 每位访客可提问 10 次，导入、整理等其他 AI 功能合计 30 次，都不会重置 | Eliac 不限次数，以服务商的额度和收费为准 |
| 课件文字、导图和考点 | 存在网站的服务器上 | 存在自己的 Chrome 里 |

看示例内容不占次数。使用在线示例的 AI 功能时，相关文字会发给 AI 服务处理，**请不要导入隐私或保密资料**。次数用完，或想长期使用，请安装下面的扩展。在线示例可能会调整或下线。

## 安装

1. 在本页点 **Code → Download ZIP** 并解压（或用 `git clone`）。
2. 在 Chrome 地址栏打开 `chrome://extensions`，打开右上角的**开发者模式**。
3. 点**加载已解压的扩展程序**，选择含有 `manifest.json` 的那个文件夹。
4. 点工具栏上的 Eliac 图标打开（找不到时先点拼图图标，再把它固定）。

安装后请不要移动或删除这个文件夹：换位置重新加载会变成另一个扩展，原来的数据不会跟过去。需要 Chrome 120 或更高版本。

## 填写 API

点右上角的 **AI 设置**：

1. 选择服务商，接口地址会自动填好；也可以选「自定义」自己填。
2. 填 API Key。
3. 填模型名，或点**获取模型列表**来选。
4. 点**测试连接**，没问题后点**保存**。Chrome 会询问是否允许访问这个接口的域名，请选「允许」。

| 协议 | 适用 |
| --- | --- |
| OpenAI 兼容 | DeepSeek、Kimi、通义千问、智谱、OpenAI、Gemini、OpenRouter、Ollama，以及其他提供 `/chat/completions` 的服务 |
| Anthropic | Claude，以及其他提供 `/messages` 的服务 |

接口地址填到 `/v1` 这一层，不用带 `/chat/completions`。接口必须是 `https://`，只有本机（localhost、127.0.0.1）可以用 `http://`。国内站和国际站的地址可能不同，以服务商后台显示的为准。

**用 Ollama**：API Key 留空。如果提示没有权限（403），把环境变量 `OLLAMA_ORIGINS` 设为 `chrome-extension://*`，再重启 Ollama。

调用 AI 的费用由你的服务商收取。导入素材会分批调用模型；阅读自己导入的素材时，也会自动调用模型整理关键词。

## 隐私

这里说的是 Chrome 扩展，在线示例见上面的「在线示例」。

- API Key 以明文存在本机的 `chrome.storage.local`，不会同步到其他设备。请不要在公用电脑上填写；点「清除设置」可以删掉。
- 使用 AI 功能时，相关的课件文字、问题和笔记会发给你填写的接口。PDF 原文件和截图图片不会发送。
- 扩展没有统计代码，也没有作者的服务器。打开示例论文时，会从 arXiv 下载那一篇 PDF。
- 扩展只在你同意后访问你填写的接口域名。
- **卸载扩展会删除里面的全部数据**，重要的笔记请先导出。

## 开发

不需要安装依赖，也不需要构建。改完代码后，在 `chrome://extensions` 里点刷新。

| 位置 | 内容 |
| --- | --- |
| `manifest.json`、`background.js` | 扩展配置、点图标打开页面 |
| `app/app.js` | 界面 |
| `app/ai-settings.js`、`app/backend/settings.mjs` | AI 设置 |
| `app/backend/llm.mjs` | 调用 AI 接口 |
| `app/backend/routes.mjs` | 导图、考点、文献等业务逻辑和提示词 |
| `app/backend/db.mjs` | 用 IndexedDB 做的本机数据库 |
| `app/vendor/` | 第三方库（Chrome 扩展不能加载远程代码，所以随项目提供） |

测试会用本机 Chrome 和一个临时用户目录，接口是假的，不花钱（需要 Node.js 22 或更高版本）：

```
node test/chrome.mjs
```

## 第三方内容

- 示例课件、考题和论文的来源与许可见 [app/demo/NOTICE.txt](app/demo/NOTICE.txt)。
- 第三方库的许可文件在 `app/vendor/` 的各个目录里：marked 12.0.2、KaTeX 0.16.9、D3 7.9.0、markmap-lib / markmap-view 0.17.2、html2canvas 1.4.1、JSZip 3.10.1、PDF.js 4.6.82。其中 KaTeX 的样式表只保留了 woff2 字体。
