package supervisor

import (
	"encoding/binary"
	"testing"
)

func TestWindowsListenerTableParsing(t *testing.T) {
	b := make([]byte, 28)
	binary.LittleEndian.PutUint32(b, 1)
	binary.LittleEndian.PutUint32(b[4:], 2)
	copy(b[8:], []byte{127, 0, 0, 1})
	binary.BigEndian.PutUint16(b[12:], 9222)
	binary.LittleEndian.PutUint32(b[24:], 42)
	r, e := parseListenerTable(b, false)
	if e != nil {
		t.Fatal(e)
	}
	p, e := uniqueLoopbackOwner(9222, r)
	if e != nil || p != 42 {
		t.Fatalf("%v %v", p, e)
	}
	if _, e = parseListenerTable(b[:20], false); e == nil {
		t.Fatal("truncated table accepted")
	}
	if _, e = uniqueLoopbackOwner(9222, r, r); e == nil {
		t.Fatal("duplicate listener accepted")
	}
	if _, e = uniqueLoopbackOwner(9222, r, []tcpListener{{9222, 43, false}}); e == nil {
		t.Fatal("IPv6 listener accepted")
	}
	if _, e = uniqueLoopbackOwner(9223, r); e == nil {
		t.Fatal("missing listener accepted")
	}
}
func TestWindowsIPv6ListenerTableParsing(t *testing.T) {
	b := make([]byte, 60)
	binary.LittleEndian.PutUint32(b, 1)
	binary.BigEndian.PutUint16(b[24:], 9222)
	binary.LittleEndian.PutUint32(b[52:], 2)
	binary.LittleEndian.PutUint32(b[56:], 42)
	r, e := parseListenerTable(b, true)
	if e != nil || len(r) != 1 || r[0].port != 9222 || r[0].pid != 42 || r[0].loopback4 {
		t.Fatalf("%v %v", r, e)
	}
	if _, e = uniqueLoopbackOwner(9222, r); e == nil {
		t.Fatal("IPv6 accepted")
	}
}
