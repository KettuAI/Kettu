package store

import (
	"bytes"

	"github.com/kettuai/kettu/native/core/internal/js"
)

func contains(raw []byte, text string) bool { return bytes.Contains(raw, []byte(text)) }

// decisionMedia adds the hashes of the pictures and pages of a decision's options, now and before.
func decisionMedia(raw js.Value, add func(hash string)) {
	decision := raw.Object()
	scan := func(options js.Value) {
		for _, option := range options.Array() {
			preview := option.Object().Object("preview")
			for _, name := range []string{"blob", "htmlBlob", "pngBlob"} {
				if hash, _ := preview[name].String(); isHash(hash) {
					add(hash)
				}
			}
		}
	}
	scan(decision["options"])
	for _, earlier := range decision["history"].Array() {
		scan(earlier.Object()["options"])
	}
}

// sideChatMedia adds the hashes of the images sent beside the conversation.
func sideChatMedia(session js.Value, add func(hash string)) {
	if !contains(session, `"blob"`) {
		return
	}
	images := func(of js.Object) {
		for _, image := range of["images"].Array() {
			if hash, _ := image.Object()["blob"].String(); isHash(hash) {
				add(hash)
			}
		}
	}
	for _, entry := range session.Object().Object("sideChat")["entries"].Array() {
		question := entry.Object()
		images(question)
		for _, steer := range question["steers"].Array() {
			images(steer.Object())
		}
	}
}
