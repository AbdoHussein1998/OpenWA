package supervisor

import (
	"encoding/binary"
	"errors"
)

// Parse Windows MIB_TCPTABLE_OWNER_PID / MIB_TCP6TABLE_OWNER_PID rows. Reject
// partial or oversized tables instead of accepting incomplete ownership data.
// Kept platform-neutral so binary parsing can be tested on Linux too.
type tcpListener struct {
	port      uint16
	pid       uint32
	loopback4 bool
}

func parseListenerTable(data []byte, ipv6 bool) ([]tcpListener, error) {
	const maxRows = 1 << 20
	size, portAt, pidAt, stateAt := 24, 8, 20, 0
	if ipv6 {
		size, portAt, pidAt, stateAt = 56, 20, 52, 48
	}
	if len(data) < 4 {
		return nil, errors.New("SUPERVISOR_TCP_TABLE_INVALID")
	}
	count := uint64(binary.LittleEndian.Uint32(data))
	if count > maxRows || 4+count*uint64(size) > uint64(len(data)) {
		return nil, errors.New("SUPERVISOR_TCP_TABLE_INVALID")
	}
	rows := make([]tcpListener, 0, int(count))
	for i := 0; i < int(count); i++ {
		r := data[4+i*size : 4+(i+1)*size]
		if binary.LittleEndian.Uint32(r[stateAt:]) != 2 {
			return nil, errors.New("SUPERVISOR_TCP_TABLE_INVALID")
		}
		rows = append(rows, tcpListener{port: binary.BigEndian.Uint16(r[portAt:]), pid: binary.LittleEndian.Uint32(r[pidAt:]), loopback4: !ipv6 && r[4] == 127 && r[5] == 0 && r[6] == 0 && r[7] == 1})
	}
	return rows, nil
}
func uniqueLoopbackOwner(port uint16, tables ...[]tcpListener) (uint32, error) {
	if port == 0 {
		return 0, errors.New("SUPERVISOR_CDP_PORT_INVALID")
	}
	var pid uint32
	for _, table := range tables {
		for _, r := range table {
			if r.port != port {
				continue
			}
			if !r.loopback4 || r.pid == 0 || pid != 0 {
				return 0, errors.New("SUPERVISOR_CDP_LISTENER_AMBIGUOUS")
			}
			pid = r.pid
		}
	}
	if pid == 0 {
		return 0, errors.New("SUPERVISOR_CDP_LISTENER_MISSING")
	}
	return pid, nil
}
