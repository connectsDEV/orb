#include "RoomSocket.h"
#include "HAL/Event.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "HAL/RunnableThread.h"
#include "Windows/WindowsHWrapper.h"
#include "Windows/AllowWindowsPlatformTypes.h"
#include <winhttp.h>

namespace
{
constexpr int32 MaxBytes = 512 * 1024;
constexpr int32 TimeoutMs = 4000;

// The worker owns every handle. Async WinHTTP calls let it cancel an outstanding read or
// upgrade without cross-thread handle closure or blocking the game thread on an unresponsive peer.
struct FOperation
{
    FEvent* Ready = FPlatformProcess::GetSynchEventFromPool();
    FEvent* Closed = FPlatformProcess::GetSynchEventFromPool();
    std::atomic<DWORD> Status{0};
    WINHTTP_WEB_SOCKET_STATUS Buffer{};

    ~FOperation()
    {
        FPlatformProcess::ReturnSynchEventToPool(Ready);
        FPlatformProcess::ReturnSynchEventToPool(Closed);
    }

    static void CALLBACK Update(HINTERNET, DWORD_PTR Context, DWORD Code, void* Info, DWORD Size)
    {
        if (!Context) return;
        auto& O = *reinterpret_cast<FOperation*>(Context);
        switch (Code)
        {
        case WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING: O.Closed->Trigger(); return;
        case WINHTTP_CALLBACK_STATUS_READ_COMPLETE:
            if (Size != sizeof(WINHTTP_WEB_SOCKET_STATUS) || !Info) Code = WINHTTP_CALLBACK_STATUS_REQUEST_ERROR;
            else O.Buffer = *static_cast<const WINHTTP_WEB_SOCKET_STATUS*>(Info);
            break;
        case WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE:
        case WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE:
        case WINHTTP_CALLBACK_STATUS_WRITE_COMPLETE:
        case WINHTTP_CALLBACK_STATUS_REQUEST_ERROR: break;
        default: return;
        }
        O.Status.store(Code);
        O.Ready->Trigger();
    }

    bool Wait(DWORD Expected, double Until, const std::atomic<bool>& Stopped)
    {
        while (!Stopped.load() && FPlatformTime::Seconds() < Until)
        {
            if (Ready->Wait(50)) return Status.load() == Expected;
        }
        return false;
    }
};

struct FHandle
{
    HINTERNET Value;
    explicit FHandle(HINTERNET Handle) : Value(Handle) {}
    ~FHandle() { Close(); }
    FHandle(const FHandle&) = delete;

    bool Watch(FOperation& Operation)
    {
        auto Context = reinterpret_cast<DWORD_PTR>(&Operation);
        if (!WinHttpSetOption(Value, WINHTTP_OPTION_CONTEXT_VALUE, &Context, sizeof(Context)) ||
            WinHttpSetStatusCallback(Value, FOperation::Update, WINHTTP_CALLBACK_FLAG_ALL_COMPLETIONS | WINHTTP_CALLBACK_FLAG_HANDLES, 0) == WINHTTP_INVALID_STATUS_CALLBACK) return false;
        Watcher = &Operation;
        return true;
    }

    void WatchInherited(FOperation& Operation) { Watcher = &Operation; }

    void Close()
    {
        if (!Value) return;
        WinHttpCloseHandle(Value);
        Value = nullptr;
        // HANDLE_CLOSING is the last callback. Keep its context alive until cancellation completes.
        if (Watcher) Watcher->Closed->Wait();
    }
private:
    FOperation* Watcher = nullptr;
};

bool Pending(DWORD Status) { return Status == NO_ERROR || Status == ERROR_IO_PENDING; }

bool ReadText(FHandle& Socket, FOperation& Operation, double Until, const std::atomic<bool>& Stopped, FString& Text)
{
    uint8 Chunk[8192];
    TArray<uint8> Bytes;
    for (;;)
    {
        if (!Pending(WinHttpWebSocketReceive(Socket.Value, Chunk, sizeof(Chunk), nullptr, nullptr)) ||
            !Operation.Wait(WINHTTP_CALLBACK_STATUS_READ_COMPLETE, Until, Stopped))
        {
            Socket.Close(); // Cancellation must complete while Chunk is still alive.
            return false;
        }
        const auto [Count, Type] = Operation.Buffer;
        if ((Type != WINHTTP_WEB_SOCKET_UTF8_FRAGMENT_BUFFER_TYPE && Type != WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE) ||
            Count > DWORD(MaxBytes - Bytes.Num())) return false;
        Bytes.Append(Chunk, Count);
        if (Type == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE) break;
        if (!Count) return false;
    }
    if (Bytes.IsEmpty() || Bytes.Contains(0)) return false;
    const char* Data = reinterpret_cast<const char*>(Bytes.GetData());
    const int Count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, Data, Bytes.Num(), nullptr, 0);
    if (!Count) return false;
    Text.GetCharArray().SetNumUninitialized(Count + 1);
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, Data, Bytes.Num(), Text.GetCharArray().GetData(), Count) != Count) return false;
    Text.GetCharArray()[Count] = 0;
    return true;
}
}

bool FBagleSocketAddress::Parse(const FString& Url, FBagleSocketAddress& Out)
{
    if (Url.Len() > 2048 || !Url.StartsWith(TEXT("wss:") TEXT("//"), ESearchCase::CaseSensitive)) return false;
    for (TCHAR Char : Url)
        if (Char < 33 || Char > 126 || Char == '@' || Char == '?' || Char == '#' || Char == '\\' || Char == '%') return false;
    const FString Https = TEXT("https:") + Url.Mid(4);
    URL_COMPONENTS Parts{};
    Parts.dwStructSize = sizeof(Parts);
    Parts.dwHostNameLength = Parts.dwUrlPathLength = Parts.dwExtraInfoLength = Parts.dwUserNameLength = Parts.dwPasswordLength = DWORD(-1);
    if (!WinHttpCrackUrl(*Https, Https.Len(), 0, &Parts) || Parts.nScheme != INTERNET_SCHEME_HTTPS ||
        !Parts.dwHostNameLength || !Parts.nPort || Parts.dwExtraInfoLength || Parts.dwUserNameLength || Parts.dwPasswordLength) return false;
    Out.Host = FString(Parts.dwHostNameLength, Parts.lpszHostName);
    Out.Path = Parts.dwUrlPathLength ? FString(Parts.dwUrlPathLength, Parts.lpszUrlPath) : TEXT("/");
    Out.Port = Parts.nPort;
    return true;
}

FBagleRoomSocket::FBagleRoomSocket(FBagleSocketAddress InAddress)
    : Address(MoveTemp(InAddress)), Ready(FPlatformProcess::GetSynchEventFromPool()) {}

FBagleRoomSocket::~FBagleRoomSocket()
{
    Stop();
    if (Thread) { Thread->WaitForCompletion(); delete Thread; }
    FPlatformProcess::ReturnSynchEventToPool(Ready);
}

bool FBagleRoomSocket::Start()
{
    Thread = FRunnableThread::Create(this, TEXT("BagleRoomWss"));
    return Thread != nullptr;
}

void FBagleRoomSocket::Stop()
{
    Stopped.store(true);
    Ready->Trigger();
}

void FBagleRoomSocket::Send(FString Message)
{
    Outgoing.Enqueue(MoveTemp(Message));
    Ready->Trigger();
}

uint32 FBagleRoomSocket::Run()
{
    Exchange(); // Report generic transport failure only; never log peer frames or credentials.
    Done.store(true);
    return 0;
}

bool FBagleRoomSocket::Exchange()
{
    FHandle Session(WinHttpOpen(L"BagleRoom/0.1", WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, WINHTTP_FLAG_ASYNC));
    if (!Session.Value || !WinHttpSetTimeouts(Session.Value, TimeoutMs, TimeoutMs, TimeoutMs, TimeoutMs) || Stopped.load()) return false;
    FHandle Connection(WinHttpConnect(Session.Value, *Address.Host, Address.Port, 0));
    if (!Connection.Value) return false;
    FOperation Upgrade, Transfer;
    FHandle Request(WinHttpOpenRequest(Connection.Value, L"GET", *Address.Path, nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, WINHTTP_FLAG_SECURE));
    DWORD Redirect = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    DWORD Disabled = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_AUTHENTICATION;
    const double ConnectUntil = FPlatformTime::Seconds() + TimeoutMs / 1000.0;
    if (!Request.Value || !WinHttpSetOption(Request.Value, WINHTTP_OPTION_REDIRECT_POLICY, &Redirect, sizeof(Redirect)) ||
        !WinHttpSetOption(Request.Value, WINHTTP_OPTION_DISABLE_FEATURE, &Disabled, sizeof(Disabled)) ||
        !WinHttpSetOption(Request.Value, WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, nullptr, 0) || Stopped.load() || !Request.Watch(Upgrade) ||
        !WinHttpSendRequest(Request.Value, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, reinterpret_cast<DWORD_PTR>(&Upgrade)) ||
        !Upgrade.Wait(WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE, ConnectUntil, Stopped) || !WinHttpReceiveResponse(Request.Value, nullptr) ||
        !Upgrade.Wait(WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE, ConnectUntil, Stopped)) return false;
    DWORD Status = 0, Size = sizeof(Status);
    if (!WinHttpQueryHeaders(Request.Value, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &Status, &Size, WINHTTP_NO_HEADER_INDEX) || Status != 101) return false;
    // CompleteUpgrade sets the socket context. Callbacks are inherited from the upgrade
    // request; keep the transfer context alive until after the socket handle closes.
    FHandle Socket(WinHttpWebSocketCompleteUpgrade(Request.Value, reinterpret_cast<DWORD_PTR>(&Transfer)));
    if (!Socket.Value) return false;
    Socket.WatchInherited(Transfer);
    Request.Close();
    while (!Stopped.load())
    {
        FString Message;
        if (!Outgoing.Dequeue(Message)) { Ready->Wait(); continue; }
        if (Stopped.load()) break;
        const double Until = FPlatformTime::Seconds() + TimeoutMs / 1000.0;
        {
            FTCHARToUTF8 Utf8(*Message);
            if (Utf8.Length() > MaxBytes || !Pending(WinHttpWebSocketSend(Socket.Value, WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE,
                const_cast<ANSICHAR*>(Utf8.Get()), Utf8.Length())) || !Transfer.Wait(WINHTTP_CALLBACK_STATUS_WRITE_COMPLETE, Until, Stopped))
            {
                Socket.Close(); // WinHTTP must no longer reference Utf8's buffer when it is destroyed.
                return false;
            }
        }
        Message.Reset();
        if (!ReadText(Socket, Transfer, Until, Stopped, Message)) return false;
        if (!Stopped.load()) Incoming.Enqueue(MoveTemp(Message));
    }
    return true;
}

#include "Windows/HideWindowsPlatformTypes.h"
