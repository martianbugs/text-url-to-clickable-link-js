# Text URL to Clickable Link

Tampermonkey 用户脚本，自动将页面中的纯文本 URL 转换为可点击的 `<a>` 标签链接。转换是永久性的，支持网站排除。

## 功能

- **自动转换** — 页面加载后立即将可见区域的纯文本 `https://...` URL 替换为可点击链接，视口外区域在浏览器空闲时渐进处理。
- **新标签页打开** — 点击转换后的链接默认在新标签页打开。
- **动态内容支持** — 通过 MutationObserver 监听 SPA 路由切换、无限滚动等动态插入的内容，自动处理新出现的 URL。
- **网站排除** — 可排除指定域名，脚本在排除网站上完全不执行。
- **编辑器安全** — 自动跳过 CodeMirror、Monaco、ProseMirror、Quill、Ace、CKEditor 等编辑区域，不会干扰用户正在输入的内容。
- **代码区域安全** — 跳过 `<code>`、`<pre>`、`<kbd>`、`<samp>` 等代码相关标签内的文本。

## 安装

1. 确保浏览器已安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展。
2. 打开 [text-url-to-clickable-link.user.js](./text-url-to-clickable-link.user.js)。
3. Tampermonkey 会弹出安装页面，点击「安装」。

## 使用

安装后访问任意网站，所有纯文本 URL 会自动变为蓝色带下划线的可点击链接。

通过 Tampermonkey 菜单栏图标可以访问以下命令：

| 命令 | 功能 |
|------|------|
| Toggle On/Off | 启用或禁用脚本 |
| Exclude This Site | 将当前网站加入排除列表 |
| Remove Site Exclusion | 从排除列表移除当前网站 |
| Manage All Exclusions | 编辑完整的排除域名列表（一行一个） |

## 示例

转换前：

```
怎么不放官网
https://pic.ghxi.com/download
```

转换后（页面加载后自动生效）：

```
怎么不放官网
https://pic.ghxi.com/download   ← 蓝色可点击链接
```

## 技术细节

- **视口优先** — 扫描分两阶段：可见区域同步处理，其余区域在 `requestIdleCallback` 空闲时处理。
- **DOM 安全** — TreeWalker + `acceptNode` 过滤器在遍历层面拦截无关节点；`WeakSet` 去重防止重复处理。
- **无 lastIndex 污染** — 每次 URL 匹配使用全新的 `RegExp` 实例，不与全局状态共享。
- **末尾标点剥离** — 智能剥离 URL 末尾的逗号、句号、右括号等非 URL 字符，避免链接 404。

## 网站排除

排除列表通过 Tampermonkey 的 `GM_setValue` 持久化存储，跨页面和浏览器重启都会保留。在排除列表中添加域名后需刷新页面生效。

支持子域名通配：排除 `example.com` 会自动匹配 `www.example.com` 和 `sub.example.com`。

## 兼容性

需要支持 `requestIdleCallback` 的现代浏览器（Chrome 47+、Firefox 55+、Edge 79+）。在不支持的环境中自动回退为同步全量处理。

## 许可证

MIT
