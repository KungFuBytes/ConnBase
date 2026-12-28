// Build from source with go build -o reverse.exe main.go
package main

import (
	"encoding/json"
	"os"
)

func main() {
	var request struct {
		ID     string
		Method string
		Params struct{ Text string }
	}
	if json.NewDecoder(os.Stdin).Decode(&request) != nil || request.Method != "run" {
		os.Exit(1)
	}
	chars := []rune(request.Params.Text)
	for i, j := 0, len(chars)-1; i < j; i, j = i+1, j-1 {
		chars[i], chars[j] = chars[j], chars[i]
	}
	json.NewEncoder(os.Stdout).Encode(map[string]any{
		"jsonrpc": "2.0", "id": request.ID, "result": map[string]any{"type": "text", "text": string(chars)},
	})
}
