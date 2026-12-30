package main

import (
	"math/big"

	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/hash/mimc"
)

const (
	ruleID   = "lap-target-3-v1"
	version  = 1
	domain   = "bagle/lap-target-3/v1"
	timeBits = 32
	maxMs    = 1<<timeBits - 1
	lapCount = 3
)

type privateLap struct {
	Ms        frontend.Variable
	Completed frontend.Variable
	Opening   frontend.Variable
}

// Public signal order is part of the versioned profile format.
type lapCircuit struct {
	ContextHi   frontend.Variable           `gnark:",public"`
	ContextLo   frontend.Variable           `gnark:",public"`
	ThresholdMs frontend.Variable           `gnark:",public"`
	Commitments [lapCount]frontend.Variable `gnark:",public"`
	Laps        [lapCount]privateLap
}

func (c *lapCircuit) Define(api frontend.API) error {
	api.ToBinary(c.ContextHi, 128)
	api.ToBinary(c.ContextLo, 128)
	api.ToBinary(c.ThresholdMs, timeBits)
	tag := new(big.Int).SetBytes([]byte(domain))
	hash, err := mimc.NewMiMC(api)
	if err != nil {
		return err
	}
	var remaining frontend.Variable = c.ThresholdMs
	for i, lap := range c.Laps {
		api.AssertIsEqual(lap.Completed, 1)
		api.ToBinary(lap.Ms, timeBits)
		api.AssertIsDifferent(lap.Ms, 0)
		api.AssertIsDifferent(lap.Opening, 0)
		for j := range i {
			api.AssertIsDifferent(lap.Opening, c.Laps[j].Opening)
		}
		remaining = api.Sub(remaining, lap.Ms)
		// One fixed-length sequence per lap; the ordinal makes the order binding.
		hash.Reset()
		hash.Write(tag, c.ContextHi, c.ContextLo, c.ThresholdMs, i+1, lap.Ms, lap.Opening)
		api.AssertIsEqual(c.Commitments[i], hash.Sum())
	}
	// The bounded integer difference is far smaller than the field modulus.
	// Negative differences cannot have a uint32 representative, even if the sum
	// would wrap a host uint32. Zero is permitted: equality passes.
	api.ToBinary(remaining, timeBits)
	return nil
}
