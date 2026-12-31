#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "Dom/JsonValue.h"
#include "Policies/CondensedJsonPrintPolicy.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"
#include <initializer_list>

namespace Bagle::Json
{
using FObject = TSharedPtr<FJsonObject>;
using FValue = TSharedPtr<FJsonValue>;
using FArray = TArray<FValue>;
inline bool Same(const FString& A, const FString& B) { return A.Equals(B, ESearchCase::CaseSensitive); }
inline FObject New() { return MakeShared<FJsonObject>(); }

inline bool Fields(const FObject& Object, std::initializer_list<const TCHAR*> Names)
{
    if (!Object || Object->Values.Num() != int32(Names.size())) return false;
    for (const auto& Pair : Object->Values)
    {
        bool bFound = false;
        for (const TCHAR* Name : Names) if (Same(Pair.Key, Name)) { bFound = true; break; }
        if (!bFound) return false;
    }
    return true;
}

inline FValue Value(const FObject& Object, const TCHAR* Key)
{
    return Object->TryGetField(Key);
}
inline FObject Object(const FValue& V) { return V && V->Type == EJson::Object ? V->AsObject() : nullptr; }
inline FObject Object(const FObject& O, const TCHAR* Key) { return Object(Value(O, Key)); }
inline bool String(const FObject& Object, const TCHAR* Key, FString& Out, bool bAllowEmpty = false)
{
    const FValue V = Value(Object, Key);
    if (!V || V->Type != EJson::String) return false;
    Out = V->AsString();
    return bAllowEmpty || !Out.IsEmpty();
}
inline bool Is(const FObject& Object, const TCHAR* Key, const FString& Expected)
{
    FString Actual;
    return String(Object, Key, Actual) && Same(Actual, Expected);
}
inline bool UInt(const FObject& Object, const TCHAR* Key, int64& Out, int64 Min = 0)
{
    const FValue V = Value(Object, Key);
    if (!V || V->Type != EJson::Number) return false;
    const double N = V->AsNumber();
    if (!(N >= Min && N <= 9007199254740991.0) || N != FMath::FloorToDouble(N)) return false;
    Out = int64(N);
    return true;
}

inline FString Print(const FObject& Object)
{
    FString Text;
    FJsonSerializer::Serialize(Object.ToSharedRef(), TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Text));
    return Text;
}
inline FString Print(const FValue& Value)
{
    FString Text;
    FJsonSerializer::Serialize(FArray{Value}, TJsonWriterFactory<TCHAR, TCondensedJsonPrintPolicy<TCHAR>>::Create(&Text));
    return Text.Mid(1, Text.Len() - 2);
}

// FJsonObject's map folds case and overwrites duplicate keys. Reject both before building the DOM.
// Also bound depth and enforce standard JSON escapes, number grammar and safe numeric range.
class FStrictReader
{
public:
    explicit FStrictReader(const TCHAR* Text) : P(Text) {}
    bool Read() { Space(); return *P == '{' && ReadValue(0) && (Space(), *P == 0); }
private:
    const TCHAR* P;
    void Space() { while (*P == ' ' || *P == '\t' || *P == '\r' || *P == '\n') ++P; }
    bool Take(TCHAR C) { Space(); if (*P != C) return false; ++P; return true; }
    static bool Digit(TCHAR C) { return C >= '0' && C <= '9'; }
    bool Literal(const TCHAR* Start) { while (*Start) { if (*P != *Start) return false; ++P; ++Start; } return true; }

    bool Hex4(TCHAR& Code)
    {
        Code = 0;
        for (int I = 0; I < 4; ++I)
        {
            const TCHAR C = *P;
            const int D = Digit(C) ? C - '0' : C >= 'a' && C <= 'f' ? C - 'a' + 10 : C >= 'A' && C <= 'F' ? C - 'A' + 10 : -1;
            if (D < 0) return false;
            ++P;
            Code = TCHAR(Code * 16 + D);
        }
        return true;
    }

    bool ReadString(FString* Key = nullptr)
    {
        if (!Take('"')) return false;
        while (*P != '"')
        {
            if (*P < 32) return false;
            TCHAR C = *P++;
            if (C == '\\')
            {
                switch (*P)
                {
                case '"': case '/': case '\\': C = *P++; break;
                case 'b': ++P; C = '\b'; break;
                case 'f': ++P; C = '\f'; break;
                case 'n': ++P; C = '\n'; break;
                case 'r': ++P; C = '\r'; break;
                case 't': ++P; C = '\t'; break;
                case 'u':
                    ++P;
                    if (!Hex4(C) || !C || (C >= 0xdc00 && C <= 0xdfff)) return false;
                    if (C >= 0xd800 && C <= 0xdbff)
                    {
                        if (Key) Key->AppendChar(C);
                        if (!Literal(TEXT("\\u")) || !Hex4(C) || C < 0xdc00 || C > 0xdfff) return false;
                    }
                    break;
                default: return false;
                }
            }
            if (Key) Key->AppendChar(C);
        }
        ++P;
        return true;
    }

    bool Number()
    {
        const TCHAR* Start = P;
        if (*P == '-') ++P;
        if (!Digit(*P)) return false;
        if (*P == '0') ++P; else while (Digit(*P)) ++P;
        if (*P == '.') { ++P; if (!Digit(*P)) return false; while (Digit(*P)) ++P; }
        if (*P == 'e' || *P == 'E')
        {
            ++P;
            if (*P == '+' || *P == '-') ++P;
            if (!Digit(*P)) return false;
            while (Digit(*P)) ++P;
        }
        const double N = FCString::Atod(Start);
        return FMath::IsFinite(N) && FMath::Abs(N) <= 9007199254740991.0;
    }

    bool ReadValue(int Depth)
    {
        if (Depth > 64) return false;
        Space();
        switch (*P)
        {
        case '{':
        {
            ++P;
            if (Take('}')) return true;
            TSet<FString> Keys;
            do
            {
                FString Key;
                if (!ReadString(&Key) || Keys.Contains(Key) || !Take(':') || !ReadValue(Depth + 1)) return false;
                Keys.Add(MoveTemp(Key));
            } while (Take(','));
            return Take('}');
        }
        case '[':
            ++P;
            if (Take(']')) return true;
            do { if (!ReadValue(Depth + 1)) return false; } while (Take(','));
            return Take(']');
        case '"': return ReadString();
        case 't': return Literal(TEXT("true"));
        case 'f': return Literal(TEXT("false"));
        case 'n': return Literal(TEXT("null"));
        default: return Number();
        }
    }
};

inline bool Parse(const FString& Text, FObject& Out)
{
    return FStrictReader(*Text).Read() && FJsonSerializer::Deserialize(TJsonReaderFactory<>::Create(Text), Out);
}
}
