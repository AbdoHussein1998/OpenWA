//go:build windows && (amd64 || arm64)

package supervisor

import (
	"errors"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

var security = syscall.NewLazyDLL("advapi32.dll")
var createRestrictedToken = security.NewProc("CreateRestrictedToken")
var isTokenRestricted = security.NewProc("IsTokenRestricted")
var setTokenInformation = security.NewProc("SetTokenInformation")

// StartRestrictedFixture is a DEVELOPMENT-ONLY primitive. The operator must
// provision explicit ACLs for Restricted Code (S-1-5-12) and the ordinary
// account. No permission fallback, token substitution or package input is
// permitted. This token is not an AppContainer or a network sandbox.
func StartRestrictedFixture(c Config) (Scope, error) {
	token, err := restrictedFixtureToken()
	if err != nil {
		return nil, err
	}
	defer token.Close()
	return startWindowsScope(c, token)
}

func restrictedFixtureToken() (syscall.Token, error) {
	process, err := syscall.GetCurrentProcess()
	if err != nil {
		return 0, errors.New("SUPERVISOR_RESTRICTED_TOKEN_SOURCE_FAILED")
	}
	var source syscall.Token
	if err := syscall.OpenProcessToken(process, syscall.TOKEN_DUPLICATE|syscall.TOKEN_QUERY|syscall.TOKEN_ASSIGN_PRIMARY|syscall.TOKEN_ADJUST_DEFAULT, &source); err != nil {
		return 0, errors.New("SUPERVISOR_RESTRICTED_TOKEN_SOURCE_FAILED")
	}
	defer source.Close()
	sid, err := syscall.StringToSid("S-1-5-12") // Restricted Code SID
	if err != nil {
		return 0, errors.New("SUPERVISOR_RESTRICTED_SID_FAILED")
	}
	restricting := syscall.SIDAndAttributes{Sid: sid}
	var result syscall.Token
	// DISABLE_MAX_PRIVILEGE, plus a restricting SID: normal AND restricted
	// access checks must pass. ACLs remain operator-managed.
	ok, _, _ := createRestrictedToken.Call(uintptr(source), 1, 0, 0, 0, 0, 1,
		uintptr(unsafe.Pointer(&restricting)), uintptr(unsafe.Pointer(&result)))
	runtime.KeepAlive(sid)
	if ok == 0 || result == 0 {
		return 0, errors.New("SUPERVISOR_RESTRICTED_TOKEN_CREATE_FAILED")
	}
	if restricted, _, _ := isTokenRestricted.Call(uintptr(result)); restricted == 0 {
		result.Close()
		return 0, errors.New("SUPERVISOR_RESTRICTED_TOKEN_UNVERIFIED")
	}
	if err := lowerToLowIntegrity(result); err != nil {
		result.Close()
		return 0, err
	}
	return result, nil
}

// Mandatory integrity is an additional write restriction, not a replacement
// for restricting SIDs, ACL provisioning or a network sandbox.
func integrityRID(token syscall.Token) (uint64, error) {
	var n uint32
	err := syscall.GetTokenInformation(token, syscall.TokenIntegrityLevel, nil, 0, &n)
	if err != syscall.ERROR_INSUFFICIENT_BUFFER || n < uint32(unsafe.Sizeof(syscall.SIDAndAttributes{})) || n > 65536 {
		return 0, errors.New("SUPERVISOR_TOKEN_INTEGRITY_UNKNOWN")
	}
	buf := make([]byte, n)
	if err := syscall.GetTokenInformation(token, syscall.TokenIntegrityLevel, &buf[0], n, &n); err != nil {
		return 0, errors.New("SUPERVISOR_TOKEN_INTEGRITY_UNKNOWN")
	}
	label := (*syscall.SIDAndAttributes)(unsafe.Pointer(&buf[0]))
	if label.Sid == nil {
		return 0, errors.New("SUPERVISOR_TOKEN_INTEGRITY_UNKNOWN")
	}
	sid, err := label.Sid.String()
	runtime.KeepAlive(buf)
	if err != nil || !strings.HasPrefix(sid, "S-1-16-") {
		return 0, errors.New("SUPERVISOR_TOKEN_INTEGRITY_UNKNOWN")
	}
	rid, err := strconv.ParseUint(strings.TrimPrefix(sid, "S-1-16-"), 10, 32)
	if err != nil {
		return 0, errors.New("SUPERVISOR_TOKEN_INTEGRITY_UNKNOWN")
	}
	return rid, nil
}
func lowerToLowIntegrity(token syscall.Token) error {
	const low = 4096
	rid, err := integrityRID(token)
	if err != nil {
		return err
	}
	if rid < low {
		return errors.New("SUPERVISOR_TOKEN_INTEGRITY_UNSUPPORTED")
	} // never elevate
	if rid == low {
		return nil
	}
	sid, err := syscall.StringToSid("S-1-16-4096")
	if err != nil {
		return errors.New("SUPERVISOR_TOKEN_INTEGRITY_SID_FAILED")
	}
	// Allocate one aligned buffer for the label and SID bytes; do not pass a
	// length larger than the memory occupied by a standalone label.
	labelSize := unsafe.Sizeof(syscall.SIDAndAttributes{})
	total := labelSize + uintptr(sid.Len())
	storage := make([]uintptr, (total+unsafe.Sizeof(uintptr(0))-1)/unsafe.Sizeof(uintptr(0)))
	label := (*syscall.SIDAndAttributes)(unsafe.Pointer(&storage[0]))
	sidBytes := unsafe.Add(unsafe.Pointer(label), labelSize)
	copy(unsafe.Slice((*byte)(sidBytes), sid.Len()), unsafe.Slice((*byte)(unsafe.Pointer(sid)), sid.Len()))
	label.Sid = (*syscall.SID)(sidBytes)
	label.Attributes = 0x20 // SE_GROUP_INTEGRITY
	ok, _, _ := setTokenInformation.Call(uintptr(token), uintptr(syscall.TokenIntegrityLevel), uintptr(unsafe.Pointer(label)), total)
	runtime.KeepAlive(storage)
	runtime.KeepAlive(sid)
	if ok == 0 {
		return errors.New("SUPERVISOR_TOKEN_INTEGRITY_SET_FAILED")
	}
	got, err := integrityRID(token)
	if err != nil || got != low {
		return errors.New("SUPERVISOR_TOKEN_INTEGRITY_UNVERIFIED")
	}
	return nil
}
