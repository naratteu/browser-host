//go:build js && wasm

// Command llm puts a fetch-style handler on a public Portal URL.
//
// It knows nothing about language models: portalExpose(options) registers on a relay and
// answers every request with options.fetch(request), a function from a standard Request to a
// Response (or a promise of one). Response bodies are streamed, so server-sent events work.
package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"syscall/js"
	"time"

	"github.com/gosuda/portal-tunnel/v2/portal/identity"
	"github.com/gosuda/portal-tunnel/v2/sdk"
	"github.com/gosuda/portal-tunnel/v2/types"
)

const maxRequestBody = 32 << 20

func main() {
	js.Global().Set("portalExpose", js.FuncOf(func(_ js.Value, args []js.Value) any {
		return promise(func() (any, error) { return expose(args[0]) })
	}))
	select {}
}

// expose takes {relay, name, identity, timeoutMs, fetch} and resolves with
// {publicURL, identity}. Passing the returned identity back in keeps the same address.
func expose(options js.Value) (any, error) {
	id, err := loadIdentity(options)
	if err != nil {
		return nil, err
	}
	saved, err := identity.Marshal(id)
	if err != nil {
		return nil, err
	}
	ctx := context.Background()
	exposure, err := sdk.Expose(ctx, id, []string{options.Get("relay").String()})
	if err != nil {
		return nil, err
	}
	handler := options.Get("fetch")
	go func() {
		_ = sdk.RunHTTP(ctx, exposure, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			serve(handler, w, r)
		}), "")
	}()

	waitCtx, waitCancel := context.WithTimeout(ctx, time.Duration(options.Get("timeoutMs").Int())*time.Millisecond)
	defer waitCancel()
	ready, err := exposure.WaitReady(waitCtx)
	if err != nil || len(ready) == 0 || ready[0].PublicURL == "" {
		_ = exposure.Close()
		return nil, errors.Join(errors.New("relay did not become ready"), err)
	}
	return map[string]any{"publicURL": ready[0].PublicURL, "identity": string(saved)}, nil
}

func loadIdentity(options js.Value) (types.Identity, error) {
	if saved := options.Get("identity"); saved.Type() == js.TypeString {
		return identity.Parse([]byte(saved.String()))
	}
	return identity.Generate(options.Get("name").String())
}

func serve(handler js.Value, w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBody))
	if err != nil {
		http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
		return
	}

	// The handler learns that the visitor went away through request.signal.
	abort := js.Global().Get("AbortController").New()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-r.Context().Done():
			abort.Call("abort")
		case <-done:
		}
	}()

	headers := js.Global().Get("Headers").New()
	for name, values := range r.Header {
		for _, value := range values {
			headers.Call("append", name, value)
		}
	}
	init := map[string]any{"method": r.Method, "headers": headers, "signal": abort.Get("signal")}
	if len(body) > 0 && r.Method != http.MethodGet && r.Method != http.MethodHead {
		bytes := js.Global().Get("Uint8Array").New(len(body))
		js.CopyBytesToJS(bytes, body)
		init["body"] = bytes
	}
	request := js.Global().Get("Request").New("https://"+r.Host+r.URL.RequestURI(), init)

	response, err := await(handler.Invoke(request))
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	each := js.FuncOf(func(_ js.Value, args []js.Value) any {
		w.Header().Add(args[1].String(), args[0].String())
		return nil
	})
	response.Get("headers").Call("forEach", each)
	each.Release()
	w.WriteHeader(response.Get("status").Int())

	flush := http.NewResponseController(w)
	_ = flush.Flush() // the status goes out now, not with the first chunk

	stream := response.Get("body")
	if !stream.Truthy() {
		return
	}
	reader := stream.Call("getReader")
	for {
		result, err := await(reader.Call("read"))
		if err != nil || result.Get("done").Bool() {
			return
		}
		value := result.Get("value")
		chunk := make([]byte, value.Get("byteLength").Int())
		js.CopyBytesToGo(chunk, value)
		if _, err := w.Write(chunk); err != nil {
			reader.Call("cancel")
			return
		}
		_ = flush.Flush()
	}
}

// await blocks the calling goroutine until value, which may be a promise, settles.
func await(value js.Value) (js.Value, error) {
	type outcome struct {
		value js.Value
		err   error
	}
	settled := make(chan outcome, 1)
	resolve := js.FuncOf(func(_ js.Value, args []js.Value) any {
		settled <- outcome{value: args[0]}
		return nil
	})
	defer resolve.Release()
	reject := js.FuncOf(func(_ js.Value, args []js.Value) any {
		settled <- outcome{err: errors.New(js.Global().Get("String").Invoke(args[0]).String())}
		return nil
	})
	defer reject.Release()
	js.Global().Get("Promise").Call("resolve", value).Call("then", resolve, reject)
	result := <-settled
	return result.value, result.err
}

func promise(run func() (any, error)) js.Value {
	executor := js.FuncOf(func(_ js.Value, args []js.Value) any {
		resolve, reject := args[0], args[1]
		go func() {
			value, err := run()
			if err != nil {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
				return
			}
			resolve.Invoke(js.ValueOf(value))
		}()
		return nil
	})
	defer executor.Release()
	return js.Global().Get("Promise").New(executor)
}
