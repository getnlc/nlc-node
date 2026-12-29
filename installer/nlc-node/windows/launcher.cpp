#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <shellapi.h>
#include <dwmapi.h>
#include <wrl.h>
#include <algorithm>
#include <atomic>
#include <cstdlib>
#include <string>
#include <vector>
#include "WebView2.h"

#if defined(__MINGW32__)
#define NLC_WV2_UUID(T) template<> inline const GUID& __mingw_uuidof<T>() { return IID_##T; }
NLC_WV2_UUID(ICoreWebView2Controller2)
NLC_WV2_UUID(ICoreWebView2Settings3)
NLC_WV2_UUID(ICoreWebView2Settings9)
NLC_WV2_UUID(ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler)
NLC_WV2_UUID(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler)
NLC_WV2_UUID(ICoreWebView2NavigationStartingEventHandler)
NLC_WV2_UUID(ICoreWebView2NewWindowRequestedEventHandler)
NLC_WV2_UUID(ICoreWebView2WebMessageReceivedEventHandler)
NLC_WV2_UUID(ICoreWebView2NavigationCompletedEventHandler)
NLC_WV2_UUID(ICoreWebView2ProcessFailedEventHandler)
#undef NLC_WV2_UUID

static HRESULT nlcCreateWebView2Environment(PCWSTR browserExecutableFolder, PCWSTR userDataFolder, ICoreWebView2EnvironmentOptions* options, ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler* handler) {
  typedef HRESULT (STDAPICALLTYPE *CreateEnvFn)(PCWSTR, PCWSTR, ICoreWebView2EnvironmentOptions*, ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler*);
  static CreateEnvFn fn = nullptr;
  if (!fn) {
    wchar_t exePath[MAX_PATH] = {};
    GetModuleFileNameW(nullptr, exePath, MAX_PATH);
    std::wstring dir(exePath);
    const size_t slash = dir.find_last_of(L"\\/");
    if (slash != std::wstring::npos) dir = dir.substr(0, slash);
    HMODULE mod = LoadLibraryW((dir + L"\\WebView2Loader.dll").c_str());
    if (!mod) mod = LoadLibraryW(L"WebView2Loader.dll");
    if (mod) fn = reinterpret_cast<CreateEnvFn>(GetProcAddress(mod, "CreateCoreWebView2EnvironmentWithOptions"));
  }
  return fn ? fn(browserExecutableFolder, userDataFolder, options, handler) : HRESULT_FROM_WIN32(ERROR_MOD_NOT_FOUND);
}

namespace nlc_wrl {
template <typename Interface, typename Fn, typename Sig = decltype(&Interface::Invoke)>
class LambdaHandler;

template <typename Interface, typename Fn, typename... Args>
class LambdaHandler<Interface, Fn, HRESULT (STDMETHODCALLTYPE Interface::*)(Args...)> final : public Interface {
  std::atomic<ULONG> refs_{1};
  Fn fn_;
public:
  explicit LambdaHandler(Fn&& fn) : fn_(std::forward<Fn>(fn)) {}
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(Interface)) {
      *ppv = static_cast<Interface*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
  ULONG STDMETHODCALLTYPE Release() override {
    const ULONG left = --refs_;
    if (left == 0) delete this;
    return left;
  }
  HRESULT STDMETHODCALLTYPE Invoke(Args... args) override {
    return fn_(args...);
  }
};

template <typename Interface, typename Fn>
Microsoft::WRL::ComPtr<Interface> Callback(Fn&& fn) {
  Microsoft::WRL::ComPtr<Interface> ptr;
  ptr.Attach(new LambdaHandler<Interface, std::decay_t<Fn>>(std::forward<Fn>(fn)));
  return ptr;
}
} // namespace nlc_wrl
using nlc_wrl::Callback;
#else
using Microsoft::WRL::Callback;
#endif
using Microsoft::WRL::ComPtr;

static std::wstring executableDirectory() {
  wchar_t path[MAX_PATH];
  GetModuleFileNameW(nullptr, path, MAX_PATH);
  std::wstring value(path);
  return value.substr(0, value.find_last_of(L"\\/"));
}

static std::wstring localStateDirectory() {
  wchar_t overrideDir[MAX_PATH];
  const DWORD overrideLen = GetEnvironmentVariableW(L"NLC_NODE_STATE_DIR", overrideDir, MAX_PATH);
  if (overrideLen > 0 && overrideLen < MAX_PATH) return std::wstring(overrideDir, overrideLen);
  wchar_t localAppData[MAX_PATH];
  if (GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, MAX_PATH) == 0) return L"";
  return std::wstring(localAppData) + L"\\NLC Node";
}

static std::wstring trayMutexName() {
  wchar_t overrideDir[MAX_PATH];
  const DWORD overrideLen = GetEnvironmentVariableW(L"NLC_NODE_STATE_DIR", overrideDir, MAX_PATH);
  if (overrideLen == 0 || overrideLen >= MAX_PATH) return L"Local\\NLCNodeTray";
  unsigned long long hash = 1469598103934665603ULL;
  for (DWORD i = 0; i < overrideLen; ++i) {
    hash ^= static_cast<unsigned long long>(overrideDir[i]);
    hash *= 1099511628211ULL;
  }
  return L"Local\\NLCNodeTray-" + std::to_wstring(hash);
}

static std::string readTextFile(const std::wstring& filePath) {
  HANDLE file = CreateFileW(filePath.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return "";
  std::vector<char> buffer(65536, '\0');
  DWORD read = 0;
  const BOOL succeeded = ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size() - 1), &read, nullptr);
  CloseHandle(file);
  return succeeded ? std::string(buffer.data(), read) : "";
}

static bool fileExists(const std::wstring& filePath) {
  const DWORD attributes = GetFileAttributesW(filePath.c_str());
  return attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

static std::string readReadyRecord() {
  const std::wstring stateDirectory = localStateDirectory();
  return stateDirectory.empty() ? "" : readTextFile(stateDirectory + L"\\ready.json");
}

static bool processIsAlive(DWORD processId) {
  HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, processId);
  if (process == nullptr) return false;
  const bool alive = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
  CloseHandle(process);
  return alive;
}

static bool readyRecordMatches(const std::string& record, DWORD processId, const std::string& launchId) {
  return record.find("\"state\":\"ready\"") != std::string::npos
    && record.find("\"pid\":" + std::to_string(processId)) != std::string::npos
    && record.find("\"launchId\":\"" + launchId + "\"") != std::string::npos;
}

// A leftover ready record only counts when its process was started before the record was last written. After a restart Windows
// reuses process ids, so the same id can belong to an unrelated program that started later.
static bool processStartedBeforeRecord(DWORD processId) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, processId);
  if (process == nullptr) return false;
  FILETIME created, exited, kernel, user;
  const bool haveTimes = GetProcessTimes(process, &created, &exited, &kernel, &user) != 0;
  CloseHandle(process);
  if (!haveTimes) return false;
  const std::wstring stateDirectory = localStateDirectory();
  WIN32_FILE_ATTRIBUTE_DATA info;
  if (stateDirectory.empty() || !GetFileAttributesExW((stateDirectory + L"\\ready.json").c_str(), GetFileExInfoStandard, &info)) return false;
  return CompareFileTime(&created, &info.ftLastWriteTime) <= 0;
}

// Whether the Node that wrote the record is still running, whatever it said about its health.
static bool recordedNodeIsRunning(const std::string& record) {
  const std::string marker = "\"pid\":";
  const size_t position = record.find(marker);
  if (position == std::string::npos) return false;
  const DWORD processId = static_cast<DWORD>(strtoul(record.c_str() + position + marker.length(), nullptr, 10));
  return processId > 0 && processIsAlive(processId) && processStartedBeforeRecord(processId);
}

static bool existingReadyRecordIsLive(const std::string& record) {
  return record.find("\"state\":\"ready\"") != std::string::npos && recordedNodeIsRunning(record);
}

static bool diagnosticsReportValid(const std::string& report) {
  return report.find("\"schemaVersion\": \"nlc-node.diagnostics/v1\"") != std::string::npos
    && (report.find("\"result\": \"pass\"") != std::string::npos
      || report.find("\"result\": \"fail\"") != std::string::npos)
    && report.find("\"contentSha256\":") != std::string::npos;
}

static bool diagnosticsReportPassed(const std::string& report) {
  return diagnosticsReportValid(report) && report.find("\"result\": \"pass\"") != std::string::npos;
}

static bool copyUtf8ToClipboard(const std::string& text) {
  if (text.empty()) return false;
  const int characterCount = MultiByteToWideChar(
    CP_UTF8,
    MB_ERR_INVALID_CHARS,
    text.data(),
    static_cast<int>(text.size()),
    nullptr,
    0
  );
  if (characterCount <= 0) return false;

  HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, static_cast<SIZE_T>(characterCount + 1) * sizeof(wchar_t));
  if (memory == nullptr) return false;
  wchar_t* buffer = static_cast<wchar_t*>(GlobalLock(memory));
  if (buffer == nullptr) {
    GlobalFree(memory);
    return false;
  }
  const int converted = MultiByteToWideChar(
    CP_UTF8,
    MB_ERR_INVALID_CHARS,
    text.data(),
    static_cast<int>(text.size()),
    buffer,
    characterCount
  );
  if (converted != characterCount) {
    GlobalUnlock(memory);
    GlobalFree(memory);
    return false;
  }
  buffer[characterCount] = L'\0';
  GlobalUnlock(memory);

  bool clipboardOpened = false;
  for (int attempt = 0; attempt < 20; attempt++) {
    if (OpenClipboard(nullptr)) {
      clipboardOpened = true;
      break;
    }
    Sleep(50);
  }
  if (!clipboardOpened) {
    GlobalFree(memory);
    return false;
  }
  if (!EmptyClipboard() || SetClipboardData(CF_UNICODETEXT, memory) == nullptr) {
    CloseClipboard();
    GlobalFree(memory);
    return false;
  }
  CloseClipboard();
  return true;
}

static int runDiagnostics(bool suppressUi, bool copyReport) {
  const std::wstring stateDirectory = localStateDirectory();
  if (stateDirectory.empty()) {
    if (!suppressUi) MessageBoxW(nullptr, L"NLC Node diagnostics could not locate local application data.", L"NLC Node Diagnostics", MB_OK | MB_ICONERROR);
    return 1;
  }
  const std::wstring reportPath = stateDirectory + L"\\NLC-Node-Diagnostics.json";
  const std::wstring hostPath = executableDirectory() + L"\\NLC Node Host.exe";
  std::wstring command = L"\"" + hostPath + L"\" --diagnose";
  std::vector<wchar_t> commandLine(command.begin(), command.end());
  commandLine.push_back(L'\0');
  STARTUPINFOW startupInfo = { sizeof(STARTUPINFOW) };
  PROCESS_INFORMATION processInfo = {};
  if (!CreateProcessW(nullptr, commandLine.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startupInfo, &processInfo)) {
    if (!suppressUi) MessageBoxW(nullptr, L"NLC Node diagnostics could not start.", L"NLC Node Diagnostics", MB_OK | MB_ICONERROR);
    return 1;
  }
  CloseHandle(processInfo.hThread);
  const DWORD waitResult = WaitForSingleObject(processInfo.hProcess, 60000);
  DWORD exitCode = 1;
  if (waitResult == WAIT_OBJECT_0) {
    GetExitCodeProcess(processInfo.hProcess, &exitCode);
  } else {
    TerminateProcess(processInfo.hProcess, 1);
    WaitForSingleObject(processInfo.hProcess, 5000);
  }
  CloseHandle(processInfo.hProcess);

  const std::string report = readTextFile(reportPath);
  const bool reportValid = fileExists(reportPath) && diagnosticsReportValid(report);
  const bool diagnosticsPassed = exitCode == 0 && reportValid && diagnosticsReportPassed(report);
  const bool clipboardCopied = !copyReport || (reportValid && copyUtf8ToClipboard(report));
  const bool passed = diagnosticsPassed && clipboardCopied;
  if (!suppressUi) {
    const wchar_t* message = passed
      ? L"NLC Node diagnostics passed. The proof report has been copied to your clipboard. Paste it into your conversation with the NLC agent."
      : !reportValid
        ? L"NLC Node diagnostics failed and could not create a valid proof report. Please run NLC Node Diagnostics again."
        : !clipboardCopied
          ? diagnosticsPassed
            ? L"NLC Node diagnostics passed, but the proof report could not be copied. Please run NLC Node Diagnostics again."
            : L"NLC Node diagnostics failed, but the proof report could not be copied. Please run NLC Node Diagnostics again."
        : L"NLC Node diagnostics failed. The proof report has been copied to your clipboard. Paste it into your conversation with the NLC agent.";
    MessageBoxW(nullptr, message, L"NLC Node Diagnostics", MB_OK | (passed ? MB_ICONINFORMATION : MB_ICONERROR));
  }
  return passed ? 0 : 1;
}

// ---- Piece M: tray indicator, single instance, window hook ----
// The Node window is a loopback page served by the host (piece K). WINDOW_PATH is the only place the launcher knows about it.
static const wchar_t* WINDOW_PATH = L"/";
static const wchar_t* TRAY_CLASS = L"NLCNodeTrayWindow";
static const wchar_t* TRAY_MUTEX = L"Local\\NLCNodeTray";
static const UINT WM_TRAY = WM_APP + 1;
static const UINT WM_SHOW_NODE_WINDOW = WM_APP + 2;
static const UINT TIMER_REFRESH = 1;
static const int EXIT_TRAY_SILENT = 3; // the Node reads this and opens the browser instead
static const UINT MENU_OPEN = 1;
static const UINT MENU_QUIT = 2;

enum class Indicator { Connected, Paused, Offline };

static std::wstring windowUrl() {
  const std::wstring stateDirectory = localStateDirectory();
  if (stateDirectory.empty()) return L"";
  // A port left behind by a Node that is gone may belong to another program by now.
  if (!recordedNodeIsRunning(readReadyRecord())) return L"";
  const std::string record = readTextFile(stateDirectory + L"\\endpoint.json");
  const std::string marker = "\"port\":";
  const size_t position = record.find(marker);
  if (position == std::string::npos) return L"";
  const unsigned long port = strtoul(record.c_str() + position + marker.length(), nullptr, 10);
  if (port == 0 || port > 65535) return L"";
  return L"http://127.0.0.1:" + std::to_wstring(port) + WINDOW_PATH;
}

static bool writeTextFile(const std::wstring& filePath, const std::string& text) {
  HANDLE file = CreateFileW(filePath.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  DWORD written = 0;
  const bool complete = WriteFile(file, text.data(), static_cast<DWORD>(text.size()), &written, nullptr) && written == text.size();
  CloseHandle(file);
  return complete;
}

// ---- The Node window: the tray app's own native window holding the host's loopback page (a WebView2 control) ----
// It is a frameless flyout, like the Windows volume or network flyouts: no title bar, no buttons, a one pixel border drawn by the page,
// opened flush above the taskbar at the bottom-right. It closes when the person clicks elsewhere or presses Escape and stays resident
// (Quit from the tray ends it). It never starts Edge or a browser, follows the Windows light / dark setting and sends links that
// leave the Node to the default browser.
static const wchar_t* NODE_WINDOW_CLASS = L"NLCNodeWindow";
static const wchar_t* SETTINGS_WINDOW_CLASS = L"NLCNodeOpenSkyWindow";
static const wchar_t* NODE_WINDOW_TITLE = L"NLC Node";
static const wchar_t* WEBVIEW2_RUNTIME_PAGE = L"https://go.microsoft.com/fwlink/p/?LinkId=2124703";
static HWND nodeWindow = nullptr;
static HICON nodeWindowIcon = nullptr;
static ComPtr<ICoreWebView2Controller> webController;
static ComPtr<ICoreWebView2> webView;
static bool webViewStarting = false;
static ComPtr<ICoreWebView2Environment> webEnvironment;
// OpenSky's settings have a window of their own beside the flyout.
static HWND settingsWindow = nullptr;
static ComPtr<ICoreWebView2Controller> settingsController;
static ComPtr<ICoreWebView2> settingsView;
static bool settingsAskedToClose = false;
static bool runtimeMessageShown = false;
static std::wstring webViewTarget;
static const wchar_t* SETTINGS_PAGE = L"#opensky";
static const UINT WM_CLOSE_SETTINGS = WM_APP + 3;
static void openSettingsWindow();
static constexpr int FLYOUT_WIDTH_CSS = 422;
static constexpr int FLYOUT_MIN_HEIGHT_CSS = 260;
static constexpr int FLYOUT_MAX_HEIGHT_CSS = 620;
static constexpr int FLYOUT_DEFAULT_HEIGHT_CSS = 320;
static constexpr int FLYOUT_MARGIN_CSS = 12;
static int currentFlyoutHeightCss = FLYOUT_DEFAULT_HEIGHT_CSS;
static void positionNodeWindow(int requestedCssHeight);

static ULONGLONG flyoutHiddenAt = 0;
static ULONGLONG flyoutShownAt = 0;
static HWINEVENTHOOK foregroundHook = nullptr;

static bool writeTextFile(const std::wstring& filePath, const std::string& text);

static std::string toUtf8(const std::wstring& text) {
  const int length = WideCharToMultiByte(CP_UTF8, 0, text.c_str(), -1, nullptr, 0, nullptr, nullptr);
  std::string utf8(length > 0 ? length - 1 : 0, '\0');
  if (length > 1) WideCharToMultiByte(CP_UTF8, 0, text.c_str(), -1, &utf8[0], length, nullptr, nullptr);
  return utf8;
}

static bool recordWindowState(const wchar_t* fileName, const std::string& text) {
  const std::wstring stateDirectory = localStateDirectory();
  return !stateDirectory.empty() && writeTextFile(stateDirectory + L"\\" + fileName, text);
}

// Tells the Node that this launcher hands over the key, so it is not taken for an older one and restarted. The Node waits 15 seconds for
// this, so one that could not be written is written again with the next tick of the clock.
static void reportLauncher() {
  static bool reported = false;
  if (!reported) reported = recordWindowState(L"launcher.json", "{\"window\":2,\"pid\":" + std::to_string(GetCurrentProcessId()) + "}");
}

static bool systemUsesDarkApps() {
  DWORD value = 1, size = sizeof(value);
  if (RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &value, &size) != ERROR_SUCCESS) return false;
  return value == 0;
}

// The same colours as the page's own light and dark sets (lib/nlc-node/ui/tokens.css --bg), so no white flash shows in dark.
static COLORREF pageBackground(bool dark) { return dark ? RGB(0x1e, 0x20, 0x25) : RGB(0xf3, 0xf4, 0xf7); }

static UINT windowDpi(HWND window) {
  typedef UINT (WINAPI *GetDpiForWindowFn)(HWND);
  static GetDpiForWindowFn getDpi = reinterpret_cast<GetDpiForWindowFn>(GetProcAddress(GetModuleHandleW(L"user32.dll"), "GetDpiForWindow"));
  const UINT dpi = (getDpi && window) ? getDpi(window) : 0;
  if (dpi) return dpi;
  HDC screen = GetDC(nullptr);
  const int fallback = GetDeviceCaps(screen, LOGPIXELSX);
  ReleaseDC(nullptr, screen);
  return fallback > 0 ? static_cast<UINT>(fallback) : 96;
}

static void applyNodeWindowTheme() {
  if (nodeWindow == nullptr) return;
  const bool dark = systemUsesDarkApps();
  const BOOL useDark = dark ? TRUE : FALSE;
  DwmSetWindowAttribute(nodeWindow, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &useDark, sizeof(useDark));
  const COLORREF color = pageBackground(dark);
  ComPtr<ICoreWebView2Controller2> controller2;
  if (webController && SUCCEEDED(webController.As(&controller2))) {
    COREWEBVIEW2_COLOR background = { 255, GetRValue(color), GetGValue(color), GetBValue(color) };
    controller2->put_DefaultBackgroundColor(background);
  }
  InvalidateRect(nodeWindow, nullptr, TRUE);
}

// The window's key, from the Node's private token file (its line break is left out). It goes to the page as a message, in memory only:
// an address would be kept in the web view's history on disk.
static std::wstring windowKey() {
  const std::wstring stateDirectory = localStateDirectory();
  if (stateDirectory.empty()) return L"";
  std::wstring key;
  for (const char c : readTextFile(stateDirectory + L"\\token")) {
    if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_') key.push_back(static_cast<wchar_t>(c));
  }
  return key;
}

static void fitWebViewToWindow() {
  if (!webController || nodeWindow == nullptr) return;
  RECT bounds;
  GetClientRect(nodeWindow, &bounds);
  webController->put_Bounds(bounds);
}

static void openOutsideTheNode(const std::wstring& address) {
  // Only secure web addresses leave the Node (for example NLC Central); anything else is ignored.
  if (address.rfind(L"https://", 0) == 0) ShellExecuteW(nullptr, L"open", address.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
}

static bool runHost(const wchar_t* instruction);

static bool addressIsTheNode(const std::wstring& address) {
  return address.rfind(L"http://127.0.0.1:", 0) == 0 || address == L"about:blank";
}

static ULONGLONG browserTriedAt = 0;

static void explainMissingRuntime(HRESULT result) {
  if (runtimeMessageShown) return;
  runtimeMessageShown = true;
  recordWindowState(L"window-error.txt", "webview2-unavailable hr=" + std::to_string(static_cast<long>(result)));
  // Without WebView2 the window opens in the browser instead. Windows does not say whether a browser really appeared, so a second click
  // within two minutes counts as "I see nothing" and offers the download. No tries the browser again.
  if (nodeWindow != nullptr) ShowWindow(nodeWindow, SW_HIDE);
  const bool clickedAgain = browserTriedAt != 0 && GetTickCount64() - browserTriedAt < 120000;
  if (!clickedAgain && runHost(L"--open-window")) { browserTriedAt = GetTickCount64(); runtimeMessageShown = false; return; }
  const int choice = MessageBoxW(nullptr, L"NLC Node opens in your browser, because this computer does not have Microsoft WebView2 yet.\n\nIf you do not see it there, install WebView2 once (it is free and takes under a minute), then click the NLC Node icon again.\n\nOpen the Microsoft download page now?", L"NLC Node", MB_YESNO | MB_ICONINFORMATION);
  if (choice == IDYES) ShellExecuteW(nullptr, L"open", WEBVIEW2_RUNTIME_PAGE, nullptr, nullptr, SW_SHOWNORMAL);
  else if (clickedAgain && runHost(L"--open-window")) browserTriedAt = GetTickCount64();
  runtimeMessageShown = false;
}

static void navigateWebViewIfNeeded() {
  if (!webView || webViewTarget.empty()) return;
  const size_t originEnd = webViewTarget.find(L'/', 8);
  const std::wstring origin = webViewTarget.substr(0, originEnd == std::wstring::npos ? webViewTarget.size() : originEnd) + L"/";
  LPWSTR current = nullptr;
  bool onTarget = false;
  if (SUCCEEDED(webView->get_Source(&current)) && current != nullptr) {
    onTarget = std::wstring(current).rfind(origin, 0) == 0;
    CoTaskMemFree(current);
  }
  if (!onTarget) webView->Navigate(webViewTarget.c_str());
}

// Both windows of the Node: no developer tools or zoom, and a link that leaves the Node opens outside it.
static void keepToTheNode(ICoreWebView2* view) {
  ComPtr<ICoreWebView2Settings> settings;
  if (SUCCEEDED(view->get_Settings(&settings)) && settings) {
    settings->put_AreDevToolsEnabled(FALSE);
    settings->put_IsStatusBarEnabled(FALSE);
    settings->put_IsZoomControlEnabled(FALSE);
    ComPtr<ICoreWebView2Settings3> settings3;
    if (SUCCEEDED(settings.As(&settings3)) && settings3) settings3->put_AreBrowserAcceleratorKeysEnabled(FALSE);
  }
  EventRegistrationToken token;
  view->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
    [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
      LPWSTR uri = nullptr;
      if (SUCCEEDED(args->get_Uri(&uri)) && uri != nullptr) {
        const std::wstring address(uri);
        CoTaskMemFree(uri);
        if (!addressIsTheNode(address)) { args->put_Cancel(TRUE); openOutsideTheNode(address); }
      }
      return S_OK;
    }).Get(), &token);
  view->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
    [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
      args->put_Handled(TRUE);
      LPWSTR uri = nullptr;
      if (SUCCEEDED(args->get_Uri(&uri)) && uri != nullptr) {
        const std::wstring address(uri);
        CoTaskMemFree(uri);
        openOutsideTheNode(address);
      }
      return S_OK;
    }).Get(), &token);
}

static void reopenPage(ICoreWebView2* sender);

// Answers the page's request for the key, and only the page of the Node that is running now. The key is read before the port: the
// Node removes its old port before it makes a new key, so a new key can never go to an old port.
static void giveKeyToPage(ICoreWebView2* sender, ICoreWebView2WebMessageReceivedEventArgs* args) {
  const std::wstring key = windowKey();
  const std::wstring url = windowUrl();
  LPWSTR source = nullptr;
  if (key.empty() || url.empty() || sender == nullptr || FAILED(args->get_Source(&source)) || source == nullptr) return;
  const bool ownPage = std::wstring(source).rfind(url, 0) == 0;
  CoTaskMemFree(source);
  if (ownPage) sender->PostWebMessageAsString((L"key:" + key).c_str());
  else reopenPage(sender); // the page of an earlier Node: load it from the one that is running
}

// The page's Node stopped. Once a Node is running again the page is loaded from it; until then the page keeps asking.
static void reopenPage(ICoreWebView2* sender) {
  const std::wstring url = windowUrl();
  if (url.empty() || sender == nullptr) return;
  webViewTarget = url;
  const std::wstring target = (settingsView && sender == settingsView.Get()) ? (url + SETTINGS_PAGE) : url;
  sender->Navigate(target.c_str());
}

// Runs this copy's own Node program with one instruction and says whether it reported success.
static bool runHost(const wchar_t* instruction) {
  const std::wstring hostPath = executableDirectory() + L"\\NLC Node Host.exe";
  std::wstring command = L"\"" + hostPath + L"\" " + instruction;
  std::vector<wchar_t> commandLine(command.begin(), command.end());
  commandLine.push_back(L'\0');
  STARTUPINFOW startupInfo = { sizeof(STARTUPINFOW) };
  PROCESS_INFORMATION processInfo = {};
  if (!CreateProcessW(nullptr, commandLine.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startupInfo, &processInfo)) return false;
  CloseHandle(processInfo.hThread);
  DWORD exitCode = 1;
  if (WaitForSingleObject(processInfo.hProcess, 15000) == WAIT_OBJECT_0) GetExitCodeProcess(processInfo.hProcess, &exitCode);
  CloseHandle(processInfo.hProcess);
  return exitCode == 0;
}

// The window's browser unpacks its own updates in the temporary folder and moves them into its data folder. A moved file keeps the
// permissions of where it was made, so whoever may write to Temp could change it. The browser is therefore started with a temporary
// folder inside the private folder: it takes this process's environment when it starts, and every other program gets the usual one.
static const wchar_t* const TEMP_NAMES[2] = { L"TMP", L"TEMP" };
static std::wstring usualTemp[2];
static bool tempIsOwn = false;

static void useOwnTemp(const std::wstring& stateDirectory) {
  if (tempIsOwn || stateDirectory.empty()) return;
  const std::wstring folder = stateDirectory + L"\\webview2-temp";
  CreateDirectoryW(stateDirectory.c_str(), nullptr);
  if (!CreateDirectoryW(folder.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) {
    recordWindowState(L"window-error.txt", "the window's own temporary folder could not be made");
    return;
  }
  for (int i = 0; i < 2; ++i) {
    std::vector<wchar_t> value(32768);
    const DWORD length = GetEnvironmentVariableW(TEMP_NAMES[i], value.data(), static_cast<DWORD>(value.size()));
    usualTemp[i].assign(value.data(), length < value.size() ? length : 0);
    SetEnvironmentVariableW(TEMP_NAMES[i], folder.c_str());
  }
  tempIsOwn = true;
}

static void restoreTemp() {
  if (!tempIsOwn) return;
  for (int i = 0; i < 2; ++i) SetEnvironmentVariableW(TEMP_NAMES[i], usualTemp[i].empty() ? nullptr : usualTemp[i].c_str());
  tempIsOwn = false;
}

static void startWebView() {
  if (webViewStarting || webView || nodeWindow == nullptr) return;
  const std::wstring stateDirectory = localStateDirectory();
  const std::wstring dataFolder = stateDirectory.empty() ? L"" : stateDirectory + L"\\webview2";
  webViewStarting = true;
  useOwnTemp(stateDirectory);
#if defined(__MINGW32__)
  const HRESULT started = nlcCreateWebView2Environment(nullptr, dataFolder.empty() ? nullptr : dataFolder.c_str(), nullptr,
#else
  const HRESULT started = CreateCoreWebView2EnvironmentWithOptions(nullptr, dataFolder.empty() ? nullptr : dataFolder.c_str(), nullptr,
#endif
    Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
      [](HRESULT result, ICoreWebView2Environment* environment) -> HRESULT {
        if (FAILED(result) || environment == nullptr) { restoreTemp(); webViewStarting = false; explainMissingRuntime(result); return S_OK; }
        webEnvironment = environment;
        environment->CreateCoreWebView2Controller(nodeWindow,
          Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
            [](HRESULT controllerResult, ICoreWebView2Controller* controller) -> HRESULT {
              restoreTemp();
              webViewStarting = false;
              if (FAILED(controllerResult) || controller == nullptr) { explainMissingRuntime(controllerResult); return S_OK; }
              webController = controller;
              webController->get_CoreWebView2(&webView);
              if (!webView) return S_OK;
              applyNodeWindowTheme();
              fitWebViewToWindow();
              webController->put_IsVisible(TRUE);
              EventRegistrationToken token;
              keepToTheNode(webView.Get());
              // The page asks to be closed with Escape, or to open OpenSky settings in its own window.
              webView->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                  LPWSTR message = nullptr;
                  if (SUCCEEDED(args->TryGetWebMessageAsString(&message)) && message != nullptr) {
                    if (wcscmp(message, L"dismiss") == 0 && nodeWindow != nullptr) { flyoutHiddenAt = GetTickCount64(); ShowWindow(nodeWindow, SW_HIDE); }
                    if (wcscmp(message, L"opensky") == 0) {
                      openSettingsWindow();
                      if (settingsWindow != nullptr) {
                        webView->PostWebMessageAsString(L"opensky");
                        flyoutHiddenAt = GetTickCount64();
                        ShowWindow(nodeWindow, SW_HIDE);
                      }
                    }
                    if (wcscmp(message, L"key") == 0) giveKeyToPage(webView.Get(), args);
                    if (wcscmp(message, L"reopen") == 0) reopenPage(webView.Get());
                    if (wcsncmp(message, L"height:", 7) == 0) {
                      const int requested = _wtoi(message + 7);
                      if (requested > 0) positionNodeWindow(requested);
                    }
                    CoTaskMemFree(message);
                  }
                  return S_OK;
                }).Get(), &token);
              // Records that the page finished loading inside the window (its title), for verification runs.
              webView->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
                [](ICoreWebView2* sender, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
                  BOOL succeeded = FALSE;
                  args->get_IsSuccess(&succeeded);
                  LPWSTR title = nullptr;
                  sender->get_DocumentTitle(&title);
                  const std::wstring pageTitle = title ? title : L"";
                  if (title) CoTaskMemFree(title);
                  if (succeeded) recordWindowState(L"window-loaded.txt", "loaded title=" + toUtf8(pageTitle));
                  return S_OK;
                }).Get(), &token);
              // If the web view's process ever dies, the next click on the icon builds a fresh one.
              webView->add_ProcessFailed(Callback<ICoreWebView2ProcessFailedEventHandler>(
                [](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs*) -> HRESULT {
                  if (webController) webController->Close();
                  webController.Reset();
                  webView.Reset();
                  if (nodeWindow != nullptr && IsWindowVisible(nodeWindow)) PostMessageW(nodeWindow, WM_SHOW_NODE_WINDOW, 0, 0);
                  return S_OK;
                }).Get(), &token);
              navigateWebViewIfNeeded();
              return S_OK;
            }).Get());
        return S_OK;
      }).Get());
  if (FAILED(started)) {
    restoreTemp();
    webViewStarting = false;
    explainMissingRuntime(started);
  }
}

static LRESULT CALLBACK nodeWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  switch (message) {
    case WM_SIZE:
      fitWebViewToWindow();
      return 0;
    case WM_ACTIVATE:
      // Clicking another program closes the flyout (the Node keeps running in the tray). Focus going to nothing, or to this
      // program's own tray menu, keeps it open.
      if (LOWORD(wParam) == WA_INACTIVE) {
        HWND next = reinterpret_cast<HWND>(lParam);
        DWORD nextProcess = 0;
        if (next != nullptr) GetWindowThreadProcessId(next, &nextProcess);
        if (next != nullptr && nextProcess != GetCurrentProcessId() && IsWindowVisible(window)) {
          flyoutHiddenAt = GetTickCount64();
          ShowWindow(window, SW_HIDE);
        }
      }
      return 0;
    case WM_DPICHANGED: {
      positionNodeWindow(currentFlyoutHeightCss);
      return 0;
    }
    case WM_SETTINGCHANGE:
      if (lParam != 0 && wcscmp(reinterpret_cast<const wchar_t*>(lParam), L"ImmersiveColorSet") == 0) applyNodeWindowTheme();
      return 0;
    case WM_ERASEBKGND: {
      RECT area;
      GetClientRect(window, &area);
      HBRUSH brush = CreateSolidBrush(pageBackground(systemUsesDarkApps()));
      FillRect(reinterpret_cast<HDC>(wParam), &area, brush);
      DeleteObject(brush);
      return 1;
    }
    case WM_SHOW_NODE_WINDOW:
      startWebView();
      return 0;
    case WM_CLOSE:
      // Closing keeps the Node running in the tray; the page stays loaded for the next click.
      ShowWindow(window, SW_HIDE);
      return 0;
    case WM_DESTROY:
      if (webController) webController->Close();
      webController.Reset();
      webView.Reset();
      nodeWindow = nullptr;
      return 0;
  }
  return DefWindowProcW(window, message, wParam, lParam);
}

// ---- OpenSky's settings: the NLC modal in a window of its own ----
// The page draws the whole modal, so the window has no frame and no title bar; it is moved by the modal's heading. It has its own taskbar
// button, stays when another program comes forward, and there is only ever one: asking again brings it forward.
static void paintSettingsWindow() {
  if (settingsWindow == nullptr) return;
  const bool dark = systemUsesDarkApps();
  const BOOL useDark = dark ? TRUE : FALSE;
  DwmSetWindowAttribute(settingsWindow, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &useDark, sizeof(useDark));
  const COLORREF color = pageBackground(dark);
  ComPtr<ICoreWebView2Controller2> controller2;
  if (settingsController && SUCCEEDED(settingsController.As(&controller2))) {
    COREWEBVIEW2_COLOR background = { 255, GetRValue(color), GetGValue(color), GetBValue(color) };
    controller2->put_DefaultBackgroundColor(background);
  }
  InvalidateRect(settingsWindow, nullptr, TRUE);
}

static void fitSettingsView() {
  if (!settingsController || settingsWindow == nullptr) return;
  RECT bounds;
  GetClientRect(settingsWindow, &bounds);
  settingsController->put_Bounds(bounds);
}

static LRESULT CALLBACK settingsWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  switch (message) {
    case WM_SIZE:
      fitSettingsView();
      return 0;
    case WM_DPICHANGED: {
      positionNodeWindow(currentFlyoutHeightCss);
      return 0;
    }
    case WM_SETTINGCHANGE:
      if (lParam != 0 && wcscmp(reinterpret_cast<const wchar_t*>(lParam), L"ImmersiveColorSet") == 0) paintSettingsWindow();
      return 0;
    case WM_ERASEBKGND: {
      RECT area;
      GetClientRect(window, &area);
      HBRUSH brush = CreateSolidBrush(pageBackground(systemUsesDarkApps()));
      FillRect(reinterpret_cast<HDC>(wParam), &area, brush);
      DeleteObject(brush);
      return 1;
    }
    case WM_CLOSE:
      // Closed from the taskbar or with Alt+F4: the page is asked first, so that OpenSky hears of it. Asked twice, it just closes.
      if (settingsView && !settingsAskedToClose) { settingsAskedToClose = true; settingsView->PostWebMessageAsString(L"close"); return 0; }
      DestroyWindow(window);
      return 0;
    case WM_CLOSE_SETTINGS:
      DestroyWindow(window);
      return 0;
    case WM_DESTROY:
      if (settingsController) settingsController->Close();
      settingsController.Reset();
      settingsView.Reset();
      settingsWindow = nullptr;
      return 0;
  }
  return DefWindowProcW(window, message, wParam, lParam);
}

static void openSettingsWindow() {
  if (settingsWindow != nullptr) {
    if (IsIconic(settingsWindow)) ShowWindow(settingsWindow, SW_RESTORE);
    SetForegroundWindow(settingsWindow);
    return;
  }
  if (!webEnvironment || webViewTarget.empty()) return;
  HINSTANCE instance = GetModuleHandleW(nullptr);
  WNDCLASSW windowClass = {};
  windowClass.lpfnWndProc = settingsWindowProc;
  windowClass.hInstance = instance;
  windowClass.lpszClassName = SETTINGS_WINDOW_CLASS;
  windowClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  windowClass.hIcon = nodeWindowIcon;
  windowClass.style = CS_DROPSHADOW;
  RegisterClassW(&windowClass);
  // The NLC App's settings modal is 16:9; this is it at the size these settings need.
  const UINT dpi = windowDpi(nodeWindow);
  MONITORINFO screen = { sizeof(MONITORINFO) };
  GetMonitorInfoW(MonitorFromWindow(nodeWindow, MONITOR_DEFAULTTOPRIMARY), &screen);
  const RECT work = screen.rcWork;
  const int width = (std::min)(MulDiv(768, dpi, 96), static_cast<int>(work.right - work.left));
  const int height = (std::min)(MulDiv(500, dpi, 96), static_cast<int>(work.bottom - work.top));
  settingsAskedToClose = false;
  settingsWindow = CreateWindowExW(WS_EX_APPWINDOW, SETTINGS_WINDOW_CLASS, L"OpenSky", WS_POPUP | WS_CLIPCHILDREN | WS_SYSMENU | WS_MINIMIZEBOX,
    work.left + (work.right - work.left - width) / 2, work.top + (work.bottom - work.top - height) / 2, width, height, nullptr, nullptr, instance, nullptr);
  if (settingsWindow == nullptr) return;
  const int rounded = 2; // DWMWCP_ROUND
  DwmSetWindowAttribute(settingsWindow, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */, &rounded, sizeof(rounded));
  if (nodeWindowIcon != nullptr) {
    SendMessageW(settingsWindow, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(nodeWindowIcon));
    SendMessageW(settingsWindow, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(nodeWindowIcon));
  }
  paintSettingsWindow();
  ShowWindow(settingsWindow, SW_SHOW);
  SetForegroundWindow(settingsWindow);
  const HWND made = settingsWindow;
  webEnvironment->CreateCoreWebView2Controller(made,
    Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
      [made](HRESULT result, ICoreWebView2Controller* controller) -> HRESULT {
        if (FAILED(result) || controller == nullptr) { if (settingsWindow == made) DestroyWindow(made); return S_OK; }
        if (settingsWindow != made) { controller->Close(); return S_OK; } // closed before it was ready
        settingsController = controller;
        settingsController->get_CoreWebView2(&settingsView);
        if (!settingsView) return S_OK;
        keepToTheNode(settingsView.Get());
        ComPtr<ICoreWebView2Settings> settings;
        ComPtr<ICoreWebView2Settings9> settings9; // lets the page say where the window can be dragged
        if (SUCCEEDED(settingsView->get_Settings(&settings)) && settings && SUCCEEDED(settings.As(&settings9)) && settings9) settings9->put_IsNonClientRegionSupportEnabled(TRUE);
        paintSettingsWindow();
        fitSettingsView();
        settingsController->put_IsVisible(TRUE);
        EventRegistrationToken token;
        settingsView->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
          [](ICoreWebView2* sender, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
            LPWSTR message = nullptr;
            if (SUCCEEDED(args->TryGetWebMessageAsString(&message)) && message != nullptr) {
              if (wcscmp(message, L"dismiss") == 0 && settingsWindow != nullptr) PostMessageW(settingsWindow, WM_CLOSE_SETTINGS, 0, 0);
              if (wcscmp(message, L"key") == 0) giveKeyToPage(sender, args);
              if (wcscmp(message, L"reopen") == 0) reopenPage(sender);
              CoTaskMemFree(message);
            }
            return S_OK;
          }).Get(), &token);
        settingsView->add_ProcessFailed(Callback<ICoreWebView2ProcessFailedEventHandler>(
          [](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs*) -> HRESULT {
            if (settingsWindow != nullptr) PostMessageW(settingsWindow, WM_CLOSE_SETTINGS, 0, 0);
            return S_OK;
          }).Get(), &token);
        settingsView->Navigate((webViewTarget + SETTINGS_PAGE).c_str());
        return S_OK;
      }).Get());
}

// Click-away: the moment any window that is not the flyout becomes the foreground window (a click on the desktop, the taskbar or another
// program, or Alt+Tab), the flyout closes. Event-driven, no timer; the first 300 ms after it opens are ignored so opening it cannot close it.
static void CALLBACK onForegroundChanged(HWINEVENTHOOK, DWORD, HWND window, LONG, LONG, DWORD, DWORD) {
  if (nodeWindow == nullptr || window == nullptr || !IsWindowVisible(nodeWindow)) return;
  if (GetAncestor(window, GA_ROOT) == nodeWindow) return;
  if (GetTickCount64() - flyoutShownAt < 300) return;
  flyoutHiddenAt = GetTickCount64();
  ShowWindow(nodeWindow, SW_HIDE);
}

static RECT flyoutWorkArea(HWND window) {
  RECT work = {};
  HMONITOR monitor = window != nullptr ? MonitorFromWindow(window, MONITOR_DEFAULTTOPRIMARY) : nullptr;
  MONITORINFO info = { sizeof(MONITORINFO) };
  if (monitor != nullptr && GetMonitorInfoW(monitor, &info)) {
    return info.rcWork;
  }
  SystemParametersInfoW(SPI_GETWORKAREA, 0, &work, 0);
  return work;
}

static void computeFlyoutRect(HWND window, int requestedCssHeight, int& outX, int& outY, int& outWidth, int& outHeight, int& outClampedCss) {
  const UINT dpi = windowDpi(window);
  const RECT work = flyoutWorkArea(window);
  const int margin = MulDiv(FLYOUT_MARGIN_CSS, dpi, 96);
  const int workHeight = static_cast<int>(work.bottom - work.top);
  const int minPx = MulDiv(FLYOUT_MIN_HEIGHT_CSS, dpi, 96);
  const int maxWorkPx = (std::max)(minPx, workHeight - 2 * margin);
  const int maxPx = (std::min)(MulDiv(FLYOUT_MAX_HEIGHT_CSS, dpi, 96), maxWorkPx);
  const int clampedCss = (std::max)(FLYOUT_MIN_HEIGHT_CSS, (std::min)(FLYOUT_MAX_HEIGHT_CSS, requestedCssHeight));
  const int desiredPx = MulDiv(clampedCss, dpi, 96);
  outHeight = (std::max)(minPx, (std::min)(maxPx, desiredPx));
  outWidth = MulDiv(FLYOUT_WIDTH_CSS, dpi, 96);
  outX = (std::max)(static_cast<int>(work.left), static_cast<int>(work.right) - outWidth - margin);
  outY = (std::max)(static_cast<int>(work.top), static_cast<int>(work.bottom) - outHeight - margin);
  outClampedCss = clampedCss;
}

static void positionNodeWindow(int requestedCssHeight) {
  int x = 0, y = 0, width = 0, height = 0, clampedCss = FLYOUT_DEFAULT_HEIGHT_CSS;
  computeFlyoutRect(nodeWindow, requestedCssHeight, x, y, width, height, clampedCss);
  currentFlyoutHeightCss = clampedCss;
  if (nodeWindow == nullptr) return;
  SetWindowPos(nodeWindow, nullptr, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE);
  fitWebViewToWindow();
}

static bool ensureNodeWindow() {
  if (nodeWindow != nullptr) return true;
  HINSTANCE instance = GetModuleHandleW(nullptr);
  WNDCLASSW windowClass = {};
  windowClass.lpfnWndProc = nodeWindowProc;
  windowClass.hInstance = instance;
  windowClass.lpszClassName = NODE_WINDOW_CLASS;
  windowClass.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  windowClass.style = CS_DROPSHADOW;
  RegisterClassW(&windowClass);
  // Bounded dynamic-height flyout anchored flush above the taskbar in the bottom-right corner. No frame: the page draws its own border.
  const DWORD style = WS_POPUP | WS_CLIPCHILDREN;
  int x = 0, y = 0, width = 0, height = 0, clampedCss = FLYOUT_DEFAULT_HEIGHT_CSS;
  computeFlyoutRect(nullptr, currentFlyoutHeightCss, x, y, width, height, clampedCss);
  currentFlyoutHeightCss = clampedCss;
  nodeWindow = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST, NODE_WINDOW_CLASS, NODE_WINDOW_TITLE, style, x, y, width, height, nullptr, nullptr, instance, nullptr);
  if (nodeWindow == nullptr) return false;
  const int rounded = 2; // DWMWCP_ROUND
  DwmSetWindowAttribute(nodeWindow, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */, &rounded, sizeof(rounded));
  if (nodeWindowIcon != nullptr) {
    SendMessageW(nodeWindow, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(nodeWindowIcon));
    SendMessageW(nodeWindow, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(nodeWindowIcon));
  }
  applyNodeWindowTheme();
  return true;
}

static void showNodeWindow(const std::wstring& url) {
  if (!ensureNodeWindow()) return;
  positionNodeWindow(currentFlyoutHeightCss);
  webViewTarget = url;
  flyoutShownAt = GetTickCount64();
  if (foregroundHook == nullptr) foregroundHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, onForegroundChanged, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
  if (IsIconic(nodeWindow)) ShowWindow(nodeWindow, SW_RESTORE); else ShowWindow(nodeWindow, SW_SHOW);
  SetForegroundWindow(nodeWindow);
  if (webView) navigateWebViewIfNeeded(); else startWebView();
  // Verification runs read this to see that the window really opened.
  recordWindowState(L"window-shown.txt", "shown=true");
}

// Opens the Node window. In verification runs it only records the address it would open, so a build machine opens no window.
static void openWindow(bool recordOnly) {
  const std::wstring url = windowUrl();
  if (url.empty()) return;
  if (recordOnly) {
    recordWindowState(L"last-open.txt", toUtf8(url));
    return;
  }
  showNodeWindow(url);
}

// The host writes indicator.json ({"state":"connected"|"paused"|"offline"}) whenever the connection changes and at least every 20 seconds.
// A missing or stale file, or a host that is not running, shows as offline.
static Indicator readIndicator() {
  const std::wstring stateDirectory = localStateDirectory();
  if (stateDirectory.empty()) return Indicator::Offline;
  if (!existingReadyRecordIsLive(readReadyRecord())) return Indicator::Offline;
  const std::wstring indicatorPath = stateDirectory + L"\\indicator.json";
  WIN32_FILE_ATTRIBUTE_DATA info;
  if (!GetFileAttributesExW(indicatorPath.c_str(), GetFileExInfoStandard, &info)) return Indicator::Offline;
  FILETIME now;
  GetSystemTimeAsFileTime(&now);
  ULARGE_INTEGER written, current;
  written.LowPart = info.ftLastWriteTime.dwLowDateTime; written.HighPart = info.ftLastWriteTime.dwHighDateTime;
  current.LowPart = now.dwLowDateTime; current.HighPart = now.dwHighDateTime;
  if (current.QuadPart > written.QuadPart && (current.QuadPart - written.QuadPart) > 60ULL * 10000000ULL) return Indicator::Offline;
  const std::string record = readTextFile(indicatorPath);
  if (record.find("\"state\":\"connected\"") != std::string::npos) return Indicator::Connected;
  if (record.find("\"state\":\"paused\"") != std::string::npos) return Indicator::Paused;
  return Indicator::Offline;
}

// The NLC logo as the tray icon, as in the approved mockup's taskbar: a cream square with a dark border, a bold N and a short orange
// bar at the bottom-left. The connection state is no longer a colour of the icon; it is the dot in the window and the icon's tooltip.
static HICON makeLogo() {
  const int size = GetSystemMetrics(SM_CXSMICON) > 0 ? GetSystemMetrics(SM_CXSMICON) : 16;
  HDC screen = GetDC(nullptr);
  HDC dc = CreateCompatibleDC(screen);
  HBITMAP colorBitmap = CreateCompatibleBitmap(screen, size, size);
  HBITMAP maskBitmap = CreateBitmap(size, size, 1, 1, nullptr);
  HGDIOBJ oldBitmap = SelectObject(dc, colorBitmap);
  const COLORREF cream = RGB(0xf4, 0xf4, 0xef), ink = RGB(0x14, 0x18, 0x24), orange = RGB(0xd9, 0x5f, 0x12);
  HBRUSH creamBrush = CreateSolidBrush(cream), inkBrush = CreateSolidBrush(ink), orangeBrush = CreateSolidBrush(orange);
  RECT all = { 0, 0, size, size };
  FillRect(dc, &all, creamBrush);
  const int line = size >= 24 ? 2 : 1;
  RECT top = { 0, 0, size, line }, bottom = { 0, size - line, size, size }, left = { 0, 0, line, size }, right = { size - line, 0, size, size };
  FillRect(dc, &top, inkBrush); FillRect(dc, &bottom, inkBrush); FillRect(dc, &left, inkBrush); FillRect(dc, &right, inkBrush);
  HFONT font = CreateFontW(-MulDiv(size, 17, 32), 0, 0, 0, FW_BOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, ANTIALIASED_QUALITY, FIXED_PITCH | FF_MODERN, L"Consolas");
  HGDIOBJ oldFont = SelectObject(dc, font);
  SetBkMode(dc, TRANSPARENT);
  SetTextColor(dc, ink);
  RECT letter = { 0, -MulDiv(size, 1, 16), size, size - MulDiv(size, 4, 32) };
  DrawTextW(dc, L"N", 1, &letter, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOCLIP);
  RECT bar = { MulDiv(size, 4, 32), size - MulDiv(size, 5, 32), MulDiv(size, 10, 32), size - MulDiv(size, 3, 32) };
  FillRect(dc, &bar, orangeBrush);
  SelectObject(dc, oldFont);
  SelectObject(dc, oldBitmap);
  // The whole square is opaque: an all-zero mask.
  SelectObject(dc, maskBitmap);
  PatBlt(dc, 0, 0, size, size, BLACKNESS);
  SelectObject(dc, oldBitmap);
  ICONINFO iconInfo = { TRUE, 0, 0, maskBitmap, colorBitmap };
  HICON icon = CreateIconIndirect(&iconInfo);
  DeleteObject(font);
  DeleteObject(creamBrush); DeleteObject(inkBrush); DeleteObject(orangeBrush);
  DeleteObject(colorBitmap);
  DeleteObject(maskBitmap);
  DeleteDC(dc);
  ReleaseDC(nullptr, screen);
  return icon;
}

static NOTIFYICONDATAW trayIcon = {};
static HICON logoIcon = nullptr;
static int shownIndicator = -1;
static UINT taskbarCreatedMessage = 0;

static void showIndicator(HWND window, bool force) {
  const Indicator indicator = readIndicator();
  if (!force && static_cast<int>(indicator) == shownIndicator) return;
  shownIndicator = static_cast<int>(indicator);
  const wchar_t* text = indicator == Indicator::Connected ? L"NLC Node - connected"
    : indicator == Indicator::Paused ? L"NLC Node - paused"
    : L"NLC Node - offline";
  trayIcon.hIcon = logoIcon;
  trayIcon.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE;
  wcsncpy_s(trayIcon.szTip, text, _TRUNCATE);
  if (!Shell_NotifyIconW(NIM_MODIFY, &trayIcon)) Shell_NotifyIconW(NIM_ADD, &trayIcon);
  SetWindowTextW(window, text);
  // The same logo for the Node window.
  nodeWindowIcon = trayIcon.hIcon;
  if (nodeWindow != nullptr) {
    SendMessageW(nodeWindow, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(nodeWindowIcon));
    SendMessageW(nodeWindow, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(nodeWindowIcon));
  }
}

static void stopHost() { runHost(L"--stop"); }

static LRESULT CALLBACK trayProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  if (message == taskbarCreatedMessage && taskbarCreatedMessage != 0) {
    Shell_NotifyIconW(NIM_ADD, &trayIcon);
    showIndicator(window, true);
    return 0;
  }
  switch (message) {
    case WM_TIMER:
      reportLauncher();
      showIndicator(window, false);
      return 0;
    case WM_SHOW_NODE_WINDOW:
      openWindow(false);
      return 0;
    case WM_TRAY:
      if (LOWORD(lParam) == WM_LBUTTONUP || LOWORD(lParam) == WM_LBUTTONDBLCLK) {
        // The click on the tray icon took focus from the open flyout and so already closed it: that click closes, it does not reopen.
        if (GetTickCount64() - flyoutHiddenAt < 400) return 0;
        openWindow(false);
      } else if (LOWORD(lParam) == WM_RBUTTONUP) {
        HMENU menu = CreatePopupMenu();
        AppendMenuW(menu, MF_STRING, MENU_OPEN, L"Open NLC Node");
        AppendMenuW(menu, MF_STRING, MENU_QUIT, L"Quit NLC Node");
        SetMenuDefaultItem(menu, MENU_OPEN, FALSE);
        POINT cursor;
        GetCursorPos(&cursor);
        SetForegroundWindow(window);
        TrackPopupMenu(menu, TPM_RIGHTBUTTON, cursor.x, cursor.y, 0, window, nullptr);
        DestroyMenu(menu);
      }
      return 0;
    case WM_COMMAND:
      if (LOWORD(wParam) == MENU_OPEN) openWindow(false);
      if (LOWORD(wParam) == MENU_QUIT) {
        stopHost();
        if (settingsWindow != nullptr) DestroyWindow(settingsWindow);
        if (nodeWindow != nullptr) DestroyWindow(nodeWindow);
        DestroyWindow(window);
      }
      return 0;
    case WM_DESTROY:
      Shell_NotifyIconW(NIM_DELETE, &trayIcon);
      PostQuitMessage(0);
      return 0;
  }
  return DefWindowProcW(window, message, wParam, lParam);
}

static int runTray(HINSTANCE instance, bool showWindowFirst) {
  WNDCLASSW windowClass = {};
  windowClass.lpfnWndProc = trayProc;
  windowClass.hInstance = instance;
  windowClass.lpszClassName = TRAY_CLASS;
  RegisterClassW(&windowClass);
  HWND window = CreateWindowExW(0, TRAY_CLASS, L"NLC Node", WS_OVERLAPPED, 0, 0, 0, 0, nullptr, nullptr, instance, nullptr);
  if (window == nullptr) return 1;
  logoIcon = makeLogo();
  taskbarCreatedMessage = RegisterWindowMessageW(L"TaskbarCreated");
  reportLauncher();
  trayIcon = {};
  trayIcon.cbSize = sizeof(trayIcon);
  trayIcon.hWnd = window;
  trayIcon.uID = 1;
  trayIcon.uCallbackMessage = WM_TRAY;
  trayIcon.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE;
  trayIcon.hIcon = logoIcon;
  Shell_NotifyIconW(NIM_ADD, &trayIcon);
  showIndicator(window, true);
  SetTimer(window, TIMER_REFRESH, 2000, nullptr);
  if (showWindowFirst) openWindow(false);
  MSG message;
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
  return 0;
}

static bool startHostAndWait() {
  const std::wstring hostPath = executableDirectory() + L"\\NLC Node Host.exe";
  const DWORD currentProcessId = GetCurrentProcessId();
  const ULONGLONG currentTickCount = GetTickCount64();
  const std::wstring launchId = std::to_wstring(currentProcessId) + L"-" + std::to_wstring(currentTickCount);
  const std::string launchIdUtf8 = std::to_string(currentProcessId) + "-" + std::to_string(currentTickCount);
  std::wstring command = L"\"" + hostPath + L"\" --launch-id " + launchId;
  std::vector<wchar_t> commandLine(command.begin(), command.end());
  commandLine.push_back(L'\0');
  STARTUPINFOW startupInfo = { sizeof(STARTUPINFOW) };
  PROCESS_INFORMATION processInfo = {};
  if (!CreateProcessW(nullptr, commandLine.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startupInfo, &processInfo)) return false;
  CloseHandle(processInfo.hThread);
  const DWORD hostProcessId = processInfo.dwProcessId;
  // The first start makes the state folder private, which can take most of a minute on a busy computer. A Node that ends is noticed at
  // once; if it ended because another one is starting already, that one is waited for.
  bool ready = false;
  for (int attempt = 0; attempt < 600; attempt++) {
    const bool ended = WaitForSingleObject(processInfo.hProcess, 0) == WAIT_OBJECT_0;
    const std::string record = readReadyRecord();
    ready = readyRecordMatches(record, hostProcessId, launchIdUtf8) || (ended && existingReadyRecordIsLive(record));
    if (ready) break;
    if (ended && !recordedNodeIsRunning(record)) break;
    Sleep(100);
  }
  CloseHandle(processInfo.hProcess);
  return ready;
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
  // Sharp text on high-resolution screens: the window and its web view are drawn at the screen's real scale.
  typedef BOOL (WINAPI *SetDpiContextFn)(DPI_AWARENESS_CONTEXT);
  SetDpiContextFn setDpiContext = reinterpret_cast<SetDpiContextFn>(GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetProcessDpiAwarenessContext"));
  if (setDpiContext) setDpiContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  const std::wstring currentCommandLine(GetCommandLineW());
  const bool clipboardVerificationRun = currentCommandLine.find(L"--verify-clipboard") != std::wstring::npos;
  const bool verificationRun = !clipboardVerificationRun && currentCommandLine.find(L"--verify") != std::wstring::npos;
  const bool suppressUi = verificationRun || clipboardVerificationRun;
  const bool diagnosticsRun = currentCommandLine.find(L"--diagnose") != std::wstring::npos;
  const bool backgroundRun = currentCommandLine.find(L"--background") != std::wstring::npos;
  if (diagnosticsRun) return runDiagnostics(suppressUi, !verificationRun);

  // Single instance: the second launch never starts a second host or a second tray, it shows the existing window.
  HANDLE trayMutex = nullptr;
  bool trayAlreadyRunning = false;
  if (!verificationRun) {
    const std::wstring mutexName = trayMutexName();
    trayMutex = CreateMutexW(nullptr, TRUE, mutexName.c_str());
    trayAlreadyRunning = GetLastError() == ERROR_ALREADY_EXISTS;
  }

  const bool hostWasRunning = existingReadyRecordIsLive(readReadyRecord());
  if (!hostWasRunning && !startHostAndWait()) {
    // Never a dialog on the computer: the failure is recorded in the state folder, where the Node and anyone supporting it can read it.
    recordWindowState(L"launch-failure.json", "{\"state\":\"host_not_ready\",\"message\":\"NLC Node did not become ready in time.\"}");
    return 1;
  }

  if (verificationRun) {
    if (hostWasRunning) openWindow(true);
    return 0;
  }
  if (trayAlreadyRunning) {
    // The running tray app owns the window; ask it to show it (and let it come to the front).
    if (!backgroundRun) {
      // One that just started may not have its window yet. One that hangs is not asked to show anything: it might do so much later.
      HWND tray = FindWindowW(TRAY_CLASS, nullptr);
      for (int i = 0; tray == nullptr && i < 30; i += 1) { Sleep(100); tray = FindWindowW(TRAY_CLASS, nullptr); }
      DWORD_PTR answer = 0;
      if (tray == nullptr || !SendMessageTimeoutW(tray, WM_NULL, 0, 0, SMTO_ABORTIFHUNG, 5000, &answer)) return EXIT_TRAY_SILENT;
      DWORD trayProcessId = 0;
      GetWindowThreadProcessId(tray, &trayProcessId);
      if (trayProcessId != 0) AllowSetForegroundWindow(trayProcessId);
      PostMessageW(tray, WM_SHOW_NODE_WINDOW, 0, 0);
    }
    return 0;
  }
  return runTray(instance, !backgroundRun);
}
