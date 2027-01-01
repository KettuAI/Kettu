package js

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
)

// ObjectOf reads an object from a stream and keeps only the members that T has fields for, each a
// Value, an ObjectOf or a ListOf. It takes any other value too, and is nil then.
type ObjectOf[T any] struct{ It *T }

// ListOf reads the objects of an array as ObjectOf does. An item that is no object is nil, and so
// is the whole list for a value that is no array.
type ListOf[T any] []*T

// UnmarshalJSONFrom reads the next value.
func (o *ObjectOf[T]) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	o.It = nil
	if d.PeekKind() != '{' {
		return d.SkipValue()
	}
	o.It = new(T)
	return json.UnmarshalDecode(d, o.It)
}

// UnmarshalJSONFrom reads the next value.
func (l *ListOf[T]) UnmarshalJSONFrom(d *jsontext.Decoder) error {
	*l = nil
	if d.PeekKind() != '[' {
		return d.SkipValue()
	}
	if _, err := d.ReadToken(); err != nil {
		return err
	}
	*l = ListOf[T]{}
	for d.PeekKind() != ']' {
		var item ObjectOf[T]
		if err := item.UnmarshalJSONFrom(d); err != nil {
			return err
		}
		*l = append(*l, item.It)
	}
	_, err := d.ReadToken()
	return err
}
