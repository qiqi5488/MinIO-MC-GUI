# dev

开发辅助工具，不会打包进程序。

## 浏览器预览（不用编译就能改界面）

```powershell
node dev\preview\server.cjs 5179
```

打开 http://localhost:5179/ 。界面是 `src\` 里的真实文件，后端换成了 `preview\tauri-mock.js` 里的模拟数据，
改完 `src\` 刷新浏览器即可。图片处理的预览图由 `server.cjs` 生成：一张按 `w`、`h`、`dpr` 定尺寸的示意图，
上面列出收到的处理参数，用来核对参数有没有带进链接（服务器真正的处理效果要在程序里连上真实服务器看）。

地址参数可以直接打开某个状态：

| 参数 | 显示 |
|---|---|
| （无） | 自动连上第一个连接，显示对象列表 |
| `?view=transfers` / `logs` | 传输队列 / 运行日志 |
| `?dialog=connection` / `share` / `confirm` / `media` | 新建连接 / 分享 / 删除确认 / 图片处理 |
| `?dialog=media&preset=0`…`3` | 图片处理并套用第 1～4 个预设；`&tab=size\|look\|text\|mark` 切到某一页，`&link=direct` 用永久有效期链接 |
| `?state=empty` / `error` | 没有连接 / 第一个连接连不上 |
| `?theme=light` / `dark` | 相当于点过主题按钮 |
| `?types=1` | 对象列表里每种文件类型都放一个，用来看类型图标 |
| `?mica=1` | 模拟 Windows 11 Mica 窗口（页面不画背景） |

截图（用 Microsoft Edge，和 WebView2 同一内核；需要装了 Playwright 的 Python）：

```powershell
python -I dev\preview\screenshot.py "http://localhost:5179/?dialog=media&preset=0" shot.png --size 1100x760 --scheme dark
```
