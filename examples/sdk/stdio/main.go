// Build with go build -o reverse.exe main.go. The executable is never packaged.
package main

import (
	"encoding/json"
	"io"
	"os"
)

type message struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
	Result  struct {
		Accepted bool `json:"accepted"`
	} `json:"result"`
}

type session struct {
	input       *json.Decoder
	output      *json.Encoder
	initialized bool
	connected   bool
}

func (s *session) reply(id string, result any) bool {
	return s.output.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": result}) == nil
}

// Wait for one acknowledgement before processing the next block. A cancellation
// or lost pipe ends the job without publishing a partial result.
func (s *session) progress(id string, seq, percent int) bool {
	if s.output.Encode(map[string]any{
		"jsonrpc": "2.0", "id": seq, "method": "progress",
		"params": map[string]any{"requestId": id, "percent": percent},
	}) != nil {
		return false
	}
	var ack message
	if s.input.Decode(&ack) != nil || ack.JSONRPC != "2.0" {
		return false
	}
	if ack.Method == "cancel" {
		return false
	}
	var n int
	return ack.Method == "" && json.Unmarshal(ack.ID, &n) == nil && n == seq && ack.Result.Accepted
}

func (s *session) reverse(id, text string) bool {
	chars := []rune(text)
	pairs := len(chars) / 2
	step := max(1, (pairs+9)/10)
	seq := 0
	for i := 0; i < pairs; {
		end := min(pairs, i+step)
		for ; i < end; i++ {
			j := len(chars) - 1 - i
			chars[i], chars[j] = chars[j], chars[i]
		}
		seq++
		if !s.progress(id, seq, i*100/pairs) {
			return false
		}
	}
	return s.reply(id, map[string]any{"type": "text", "text": string(chars)})
}

func (s *session) serve() bool {
	for {
		var request message
		err := s.input.Decode(&request)
		if err == io.EOF {
			return !s.connected
		}
		if err != nil || request.JSONRPC != "2.0" {
			return false
		}
		if request.Method == "cancel" {
			return true
		}
		var id string
		if json.Unmarshal(request.ID, &id) != nil || id == "" {
			return false
		}
		switch request.Method {
		case "initialize":
			var init struct{ ProtocolVersion int }
			if s.initialized || json.Unmarshal(request.Params, &init) != nil || init.ProtocolVersion != 1 {
				return false
			}
			s.initialized = true
			if !s.reply(id, map[string]any{
				"protocolVersion": 1, "id": "example.go-reverse", "version": "1.1.0", "service": "example.reverse",
				"capabilities": []string{"run", "progress", "cancel"},
			}) {
				return false
			}
		case "connect", "disconnect":
			if !s.initialized {
				return false
			}
			s.connected = request.Method == "connect"
			if !s.reply(id, map[string]bool{"connected": s.connected}) {
				return false
			}
		case "run":
			var input struct{ Text *string }
			if !s.connected || json.Unmarshal(request.Params, &input) != nil || input.Text == nil {
				return false
			}
			if !s.reverse(id, *input.Text) {
				return false
			}
		default:
			return false
		}
	}
}

func main() {
	s := session{input: json.NewDecoder(os.Stdin), output: json.NewEncoder(os.Stdout)}
	s.output.SetEscapeHTML(false)
	if !s.serve() {
		os.Exit(1)
	}
}
