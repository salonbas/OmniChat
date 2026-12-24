# 即時語音模型選型

查詢日期：2026-12-24。價格與功能都來自官方頁面，沒有用第三方整理文。

## 結論

- **預設不用 key**：Chrome 辨識與朗讀，Claude（`claude-sonnet-5-6`，走已登入的 Claude Code）想 Robin 的下一句。2026-12-24 用真的服務實測，講完到 Robin 開口約 4～5 秒，而且要輪流講。
- 有 OpenAI key 時才用下面的 GPT-Live，換到的是全雙工與較短的等待。
- 語音層用 OpenAI **GPT-Live-1.2**（`gpt-live-1.2`），每分鐘 $0.05，約 $3／小時。這是語音 session 的錢；GPT-Live 的 backend 模型另外計費，這個 app 不用 backend。
- 糾錯筆記用 **Claude**（`claude-opus-5-6`）。
- Claude 目前沒有即時語音 API：官方模型總表寫的是「text and image input, text output」，文件索引裡也沒有語音端點。

選 GPT-Live 的理由：

1. 全雙工，邊聽邊講，可以打斷。OpenAI 的語音總覽把它列為新語音應用的起點。
2. 瀏覽器走 WebRTC，收音、回音消除、播放都由瀏覽器處理。本機 server 只要轉一次 SDP，key 不會進瀏覽器。
3. `speech_eagerness: "low"` 讓使用者有時間想。官方 prompt 指南有語言家教的範例。
4. 中途可以用 `session.instructions.append` 追加指令，適合「先聊、再糾錯、再講一次」的流程。

## 比較

| 模型 | 價格（官方） | 連續講 1 小時約 | 打斷 | 何時換人講 | 逐字稿 | 瀏覽器連線 |
|---|---|---|---|---|---|---|
| **OpenAI GPT-Live-1.2** | $0.05／分鐘，待機 $0.02 | $3.00 | 全雙工 | 模型判斷，`speech_eagerness` 三段 | 雙方，附毫秒時間 | WebRTC |
| OpenAI GPT-Realtime-2.1 | 語音輸入 $32、輸出 $64／1M tokens | 約 $4.5（估算） | 支援，VAD 觸發 | `server_vad` 或 `semantic_vad` | 雙方，使用者端另計費 | WebRTC |
| Meta Muse Realtime Voice 1.0 | $0.02／分鐘，連著就算 | $1.20 | 支援，非全雙工 | `endpointing_delay_ms` 200～1000 | 雙方 | 只有 WebSocket，要自己寫轉送與播放 |
| xAI grok-voice-3.0 | $0.08／分鐘 | $4.80 | 支援，非全雙工 | `server_vad` | 雙方 | WebSocket，可用短期 token |
| Amazon Nova 2.5 Sonic | 語音輸入 $3、輸出 $12／1M tokens（us-east-1） | 沒算，官方頁沒列每分鐘 token 數 | 支援 | 模型判斷 | 沒確認 | 沒確認，單次連線上限 8 分鐘 |
| Google Gemini Live 1 | 輸入 $0.005、輸出 $0.018／分鐘 | 約 $0.84 起（估算） | 支援，非全雙工 | 自動或手動 VAD | 雙方 | WebRTC |
| Google Gemini Live Duplex 1 | $0.09／分鐘，待機 $0.02 | $5.40 | 全雙工 | 連續收聽，沒有分輪 | 雙方 | WebRTC |

- GPT-Live 與 Muse 的金額都不含 backend 模型與工具費用。
- **延遲**：讀過的官方頁都沒有給端到端毫秒數，所以不列。要比就要拿 key 實測。
- GPT-Realtime-2.1 的估算：雙方各講 30 分鐘，使用者 600 tokens／分鐘、模型 1,200 tokens／分鐘，共 $2.88；再加約 4M 快取輸入 tokens（$0.40／1M）。實際會隨輪數變動。
- Gemini Live 1 的估算：整小時收音加上模型講 30 分鐘，沒算歷史 context。
- `gpt-realtime` 與 `gpt-realtime-mini` 會在 2027-01-20 停用，不要拿舊範例直接用。
- Nova 2.5 Sonic 的功能欄取自 Nova 2 Sonic 的使用手冊，2.5 沒有另外找到功能頁。
- Google 兩款只列入比較，不當預設。

**想省錢的備選是 Muse Realtime Voice**：每分鐘比 GPT-Live 便宜 60%（GPT-Live 要另外設定待機，閒置時才降到同價的 $0.02），但不是全雙工，而且要自己寫音訊轉送。語音層是可替換的 adapter，之後要換不必動陪練邏輯。

## 官方來源

- OpenAI：[Audio and voice](https://developers.openai.com/api/docs/guides/audio)、[GPT-Live](https://developers.openai.com/api/docs/guides/live)、[GPT-Live-1.2](https://developers.openai.com/api/docs/models/gpt-live-1.2)、[WebRTC](https://developers.openai.com/api/docs/guides/voice-webrtc)、[Managing sessions](https://developers.openai.com/api/docs/guides/live-conversations)、[Prompting GPT-Live](https://developers.openai.com/api/docs/guides/live-prompting)、[Pricing](https://developers.openai.com/api/docs/pricing)、[Cost optimization](https://developers.openai.com/api/docs/guides/voice-latency-cost)、[Deprecations](https://developers.openai.com/api/docs/deprecations)
- Anthropic：[Models overview](https://platform.claude.com/docs/en/models/overview)、[文件索引](https://platform.claude.com/llms.txt)
- Meta：[Muse Realtime Voice](https://dev.meta.ai/docs/muse-realtime-voice)
- xAI：[Speech to speech](https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech)、[Pricing](https://docs.grok.com/developers/pricing)
- Amazon：[Nova pricing](https://aws.amazon.com/nova/pricing/)、[Conversational speech](https://docs.aws.amazon.com/nova/latest/nova2-userguide/using-conversational-speech.html)
- Google：[Live API](https://ai.google.dev/gemini-api/docs/live-api)、[Pricing](https://ai.google.dev/gemini-api/docs/pricing)
