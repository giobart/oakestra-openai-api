package store

import "time"

// Millis converts t to the unix-millisecond integer stored in the schema.
func Millis(t time.Time) int64 { return t.UnixMilli() }

// FromMillis converts a stored unix-millisecond value back to a UTC time.
func FromMillis(ms int64) time.Time { return time.UnixMilli(ms).UTC() }
