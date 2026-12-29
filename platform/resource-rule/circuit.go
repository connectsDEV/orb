package main

import (
	"math/big"

	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/hash/mimc"
)

const (
	ruleID   = "private-resource-budget"
	version  = 1
	domain   = "private-resource-budget-v1"
	unitBits = 32
	maxUnits = 1<<unitBits - 1
)

// Public signal order is part of this version's verification contract.
// The two private resource quantities are materials and operations, in the same units.
type budgetCircuit struct {
	ContextHi   frontend.Variable `gnark:",public"`
	ContextLo   frontend.Variable `gnark:",public"`
	BudgetUnits frontend.Variable `gnark:",public"`
	Commitment  frontend.Variable `gnark:",public"`
	Materials   frontend.Variable
	Operations  frontend.Variable
	Salt        frontend.Variable
}

func (c *budgetCircuit) Define(api frontend.API) error {
	api.ToBinary(c.ContextHi, 128)
	api.ToBinary(c.ContextLo, 128)
	api.ToBinary(c.BudgetUnits, unitBits)
	api.ToBinary(c.Materials, unitBits)
	api.ToBinary(c.Operations, unitBits)
	// Both inputs and the budget are bounded. A negative remainder has a
	// field representation above the uint32 range, so this also rejects overflow.
	api.ToBinary(api.Sub(c.BudgetUnits, c.Materials, c.Operations), unitBits)
	api.AssertIsDifferent(c.Salt, 0)

	hash, err := mimc.NewMiMC(api)
	if err != nil {
		return err
	}
	// Fixed-length sequence; the versioned ASCII tag is one big-endian field element.
	hash.Write(new(big.Int).SetBytes([]byte(domain)), c.ContextHi, c.ContextLo, c.BudgetUnits, c.Materials, c.Operations, c.Salt)
	api.AssertIsEqual(c.Commitment, hash.Sum())
	return nil
}
