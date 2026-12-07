package main

import (
	"encoding/json"
	"errors"
	"fmt"
)

var (
	errInvalidJSON = errors.New("request body must be a JSON object")
	errMissingKey  = errors.New("request body is missing a string model field")
)

type modelSpan struct {
	Value string
	Start int
	End   int
}

// findTopLevelModel locates the top-level "model" string field in a JSON object without
// unmarshaling or rewriting any other field.
func findTopLevelModel(data []byte) (modelSpan, error) {
	i := skipWS(data, 0)
	if i >= len(data) || data[i] != '{' {
		return modelSpan{}, errInvalidJSON
	}
	i = skipWS(data, i+1)
	if i < len(data) && data[i] == '}' {
		return modelSpan{}, errMissingKey
	}

	var found *modelSpan
	for {
		if i >= len(data) || data[i] != '"' {
			return modelSpan{}, errInvalidJSON
		}
		keyStart := i
		keyEnd, err := scanJSONString(data, i)
		if err != nil {
			return modelSpan{}, errInvalidJSON
		}
		var key string
		if err := json.Unmarshal(data[keyStart:keyEnd], &key); err != nil {
			return modelSpan{}, errInvalidJSON
		}

		i = skipWS(data, keyEnd)
		if i >= len(data) || data[i] != ':' {
			return modelSpan{}, errInvalidJSON
		}
		i = skipWS(data, i+1)
		if i >= len(data) {
			return modelSpan{}, errInvalidJSON
		}

		valStart := i
		valEnd, err := scanJSONValue(data, i)
		if err != nil {
			return modelSpan{}, errInvalidJSON
		}

		if key == "model" {
			if data[valStart] != '"' {
				return modelSpan{}, errMissingKey
			}
			var model string
			if err := json.Unmarshal(data[valStart:valEnd], &model); err != nil {
				return modelSpan{}, errInvalidJSON
			}
			span := modelSpan{Value: model, Start: valStart, End: valEnd}
			found = &span
		}

		i = skipWS(data, valEnd)
		if i >= len(data) {
			return modelSpan{}, errInvalidJSON
		}
		if data[i] == ',' {
			i = skipWS(data, i+1)
			continue
		}
		if data[i] == '}' {
			if found == nil {
				return modelSpan{}, errMissingKey
			}
			return *found, nil
		}
		return modelSpan{}, errInvalidJSON
	}
}

// rewriteTopLevelModel replaces only the top-level "model" string value, keeping all other bytes identical.
func rewriteTopLevelModel(data []byte, span modelSpan, newModel string) ([]byte, error) {
	if span.Value == newModel {
		return data, nil
	}
	encoded, err := json.Marshal(newModel)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(data)-(span.End-span.Start)+len(encoded))
	out = append(out, data[:span.Start]...)
	out = append(out, encoded...)
	out = append(out, data[span.End:]...)
	return out, nil
}

func skipWS(data []byte, i int) int {
	for i < len(data) {
		switch data[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

func scanJSONString(data []byte, i int) (int, error) {
	if i >= len(data) || data[i] != '"' {
		return 0, fmt.Errorf("expected string at %d", i)
	}
	i++
	for i < len(data) {
		c := data[i]
		if c == '"' {
			return i + 1, nil
		}
		if c == '\\' {
			if i+1 >= len(data) {
				return 0, errors.New("unterminated escape")
			}
			i += 2
			continue
		}
		if c < 0x20 {
			return 0, fmt.Errorf("control byte in string at %d", i)
		}
		i++
	}
	return 0, errors.New("unterminated string")
}

func scanJSONValue(data []byte, i int) (int, error) {
	if i >= len(data) {
		return 0, errors.New("unexpected end of JSON")
	}
	switch data[i] {
	case '"':
		return scanJSONString(data, i)
	case '{', '[':
		depth := 0
		for i < len(data) {
			switch data[i] {
			case '"':
				end, err := scanJSONString(data, i)
				if err != nil {
					return 0, err
				}
				i = end
			case '{', '[':
				depth++
				i++
			case '}', ']':
				depth--
				i++
				if depth == 0 {
					return i, nil
				}
			default:
				i++
			}
		}
		return 0, errors.New("unterminated composite JSON value")
	default:
		start := i
		for i < len(data) {
			switch data[i] {
			case ',', '}', ']', ' ', '\t', '\r', '\n':
				if i == start {
					return 0, errors.New("empty primitive JSON value")
				}
				return i, nil
			default:
				i++
			}
		}
		if i == start {
			return 0, errors.New("empty primitive JSON value")
		}
		return i, nil
	}
}
