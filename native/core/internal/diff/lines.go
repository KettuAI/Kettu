// Package diff compares texts line by line.
package diff

import "slices"

// The steps from one text to another.
const (
	Keep   = '='
	Remove = '-'
	Add    = '+'
)

// Ends tells how many lines both begin with, and how many of the rest both end with.
func Ends(a, b []string) (start, end int) {
	most := min(len(a), len(b))
	for start < most && a[start] == b[start] {
		start++
	}
	for end < most-start && a[len(a)-1-end] == b[len(b)-1-end] {
		end++
	}
	return start, end
}

// Lines finds the fewest lines to take out of `a` and put in to make `b`, by Myers' algorithm, and
// gives a step for each line; ok is false when more than `most` of them change.
func Lines(a, b []string, most int) (steps []byte, ok bool) {
	n, m := len(a), len(b)
	if n == 0 || m == 0 {
		return append(repeat(Remove, n), repeat(Add, m)...), true
	}
	most = min(most, n+m)
	v := make([]int32, 2*most+2)
	at := func(k int) *int32 { return &v[most+k] }
	// trace holds for each step what the one before it reached, from diagonal -d to d.
	var trace [][]int32
	found := -1
search:
	for d := 0; d <= most; d++ {
		trace = append(trace, slices.Clone(v[most-d:min(most+d+1, len(v))]))
		for k := -d; k <= d; k += 2 {
			x := 0
			if d > 0 {
				if k == -d || k != d && *at(k - 1) < *at(k + 1) {
					x = int(*at(k + 1))
				} else {
					x = int(*at(k - 1)) + 1
				}
			}
			y := x - k
			for x < n && y < m && a[x] == b[y] {
				x++
				y++
			}
			*at(k) = int32(x)
			if x >= n && y >= m {
				found = d
				break search
			}
		}
	}
	if found < 0 {
		return nil, false
	}
	steps = make([]byte, 0, max(n, m)+found)
	x, y := n, m
	for d := found; d > 0; d-- {
		before := trace[d]
		k := x - y
		step, from := byte(Remove), k-1
		if k == -d || k != d && before[k-1+d] < before[k+1+d] {
			step, from = Add, k+1
		}
		fromX := int(before[from+d])
		for x > fromX && y > fromX-from {
			steps = append(steps, Keep)
			x--
			y--
		}
		steps = append(steps, step)
		x, y = fromX, fromX-from
	}
	for ; x > 0; x-- {
		steps = append(steps, Keep)
	}
	slices.Reverse(steps)
	return steps, true
}

func repeat(step byte, n int) []byte { return slices.Repeat([]byte{step}, n) }
