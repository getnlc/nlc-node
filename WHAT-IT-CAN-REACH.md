# What NLC Node can and cannot reach

Files: only in the folders the user adds in the NLC Node window. Clipboard: only while "Allow clipboard" is on. Screen, mouse, keyboard and microphone: only through OpenSky, described below.

- The whole home folder and system folders cannot be added.
- Deleting moves the item to the folder "NLC Trash" in the user's home folder; it can be restored. Nothing is deleted permanently.
- It holds no passwords. One connection credential for the customer's own NLC server is stored sealed by the OS user credential store (Windows DPAPI / macOS Keychain) in the program's settings folder. A local list of actions (time, tool, folder, path, result; never file contents) stays on this computer. If the user enters an API key for an optional OpenSky AI service, that key is encrypted in the OS credential store and sent only to the provider the user selected.
- A background program (NLC Node Host) and a small launcher. The window the user sees is a page served only on 127.0.0.1.

## OpenSky: the screen and the microphone

- OpenSky comes with the NLC App and has one switch in the NLC Node window. While it is on, the user's agents can see the screen and use the mouse and keyboard. A picture of the screen goes to the agent that asked for it, through the user's own NLC server. While it is off, nobody can.
- The microphone stays off until the user completes OpenSky voice setup or turns Voice on. While listening, short voice clips detected after speech activity are sent over the authenticated NLC Node connection to the user's own NLC server for speech-to-text transcription (reusing the NLC server's existing Moonshine/Whisper engine). No separate 450 MB voice download is required on Windows or macOS, and audio clips are not kept on disk.
- What OpenSky speaks aloud is synthesized with the computer's built-in system voice (`System.Speech` on Windows, `say` on macOS) into a temporary WAV file that is deleted immediately after playback. Choosing "Off" under Voice closes the microphone.
- A spoken request that needs an AI goes only to the choice the user selected in OpenSky Settings: (1) their own NLC agent on their NLC server, (2) their NLC subscription, or (3) their own OpenRouter API key (with NLC automatically selecting the fast model; no model picker). When set to "None", no AI receives requests or screenshots.
- When the user asks OpenSky to search or open a website, the browser sends those words to that site.
- OpenSky's settings and action log stay on this computer.

## Where it installs

- Mac: `~/Library/Application Support/NLC Node/app/NLC Node.app`; `~/Library/Application Support/NLC Node` (settings and state); `~/Library/LaunchAgents/com.nlc.node.plist` (start at login).
- Windows: `%LOCALAPPDATA%\Programs\NLC Node` (`NLC Node.exe`, `NLC Node Host.exe`); `%LOCALAPPDATA%\NLC Node` (settings and state); `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value `"NLC Node"` (start at login).

It needs no administrator rights, no sudo and no password.

## Network

| Host | When | Why |
| --- | --- | --- |
| `<the customer's own NLC address>` | installing, updating, while connected, and while OpenSky voice is listening | Download the installer and updates; keep the authenticated WebSocket to the customer's own NLC server; pair using the connection link; transcribe OpenSky voice clips via the customer's own NLC server (`POST /api/node/voice/transcribe`). |
| `127.0.0.1` | always | The NLC Node window, SSE status stream, local health checks, and local OpenSky sidecar bridge. Not reachable from other computers. |
| `huggingface.co` | only the first time the user asks for local audio captions | Downloads one Whisper speech model file (about 148 MB), verified against a fixed SHA-256 before use. Nothing is uploaded. |
| `openrouter.ai` | only if the user enters their own OpenRouter API key for OpenSky | Sends spoken requests and screen captures to OpenRouter using NLC's automatically selected fast model. |
| `(none)` | video tools (`ffmpeg`) and OS speech output | Runs locally on this computer with no network calls. |

By itself it contacts nothing else. OpenSky opens websites only when the user or an agent asks it to.
