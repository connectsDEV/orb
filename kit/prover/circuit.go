package main

import (
	"math/big"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark/constraint"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"github.com/consensys/gnark/std/hash/mimc"
	"github.com/consensys/gnark/std/math/cmp"
)

const (
	rules       = "plurality-7-v1"
	seats       = 7
	finalSeat   = 4
	signalCount = 2 + seats + 1
)

// Public field order is part of the certificate format and the verifier ABI.
type verdictCircuit struct {
	ContextHi   frontend.Variable        `gnark:",public"`
	ContextLo   frontend.Variable        `gnark:",public"`
	Commitments [seats]frontend.Variable `gnark:",public"`
	Outcome     frontend.Variable        `gnark:",public"`
	Choices     [seats]frontend.Variable
	Nonces      [seats]frontend.Variable
}

func (c *verdictCircuit) Define(api frontend.API) error {
	var counts [seats + 1]frontend.Variable
	for i := range counts {
		counts[i] = 0
	}
	api.ToBinary(c.ContextHi, 128)
	api.ToBinary(c.ContextLo, 128)
	hash, err := mimc.NewMiMC(api)
	if err != nil {
		return err
	}
	for i, choice := range c.Choices {
		var legal frontend.Variable = 0
		for target := range counts {
			if target == i+1 {
				continue
			}
			equal := api.IsZero(api.Sub(choice, target))
			legal = api.Add(legal, equal)
			counts[target] = api.Add(counts[target], equal)
		}
		api.AssertIsEqual(legal, 1)
		api.ToBinary(c.Nonces[i], 128)
		hash.Reset()
		hash.Write(c.ContextHi, c.ContextLo, i+1, choice, c.Nonces[i])
		api.AssertIsEqual(hash.Sum(), c.Commitments[i])
	}

	// Every count lies in [0, seats], so this bound covers every comparison.
	comparator := cmp.NewBoundedComparator(api, big.NewInt(seats), false)
	var outcome frontend.Variable = 0
	for target := 1; target <= seats; target++ {
		var wins frontend.Variable = 1
		for other := range counts {
			if other != target {
				wins = api.Mul(wins, comparator.IsLess(counts[other], counts[target]))
			}
		}
		outcome = api.Add(outcome, api.Mul(target, wins))
	}
	api.AssertIsEqual(outcome, c.Outcome)
	return nil
}

func compileCircuit() (constraint.ConstraintSystem, error) {
	return frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &verdictCircuit{})
}
