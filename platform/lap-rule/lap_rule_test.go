package main

import (
	"errors"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr"
	"github.com/consensys/gnark/backend/groth16"
	constraintbn254 "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/logger"
)

func TestLapStatement(t *testing.T) {
	logger.Disable()
	cs, err := compileCircuit()
	if err != nil {
		t.Fatal(err)
	}
	binding := [32]byte{2, 16: 9, 31: 4}
	var openings [lapCount]fr.Element
	for i := range openings {
		openings[i].SetUint64(uint64(i + 13))
	}
	laps := [lapCount]lap{{5, true}, {7, true}, {11, true}}
	valid := assignment(binding, 23, laps, openings)
	zero := openings
	zero[1].SetZero()
	shared := openings
	shared[1] = shared[0]
	for _, check := range []struct {
		name   string
		c      lapCircuit
		change func(*lapCircuit)
		denied bool
	}{
		{name: "at threshold", c: valid},
		{name: "below threshold", c: assignment(binding, 24, laps, openings)},
		{name: "maximum threshold equality", c: assignment(binding, maxMs, [lapCount]lap{{maxMs - 2, true}, {1, true}, {1, true}}, openings)},
		{name: "one millisecond over", c: assignment(binding, 22, laps, openings), denied: true},
		{name: "completed flags are required even with three positive times", c: assignment(binding, 23, [lapCount]lap{{5, true}, {7, false}, {11, true}}, openings), denied: true},
		{name: "zero lap", c: assignment(binding, 23, [lapCount]lap{{0, true}, {7, true}, {11, true}}, openings), denied: true},
		{name: "negative lap", c: assignment(binding, 23, [lapCount]lap{{-1, true}, {7, true}, {11, true}}, openings), denied: true},
		{name: "oversize lap", c: assignment(binding, maxMs, [lapCount]lap{{maxMs + 1, true}, {1, true}, {1, true}}, openings), denied: true},
		{name: "oversize threshold", c: assignment(binding, maxMs+1, laps, openings), denied: true},
		{name: "uint32 sum wrap to threshold", c: assignment(binding, 23, [lapCount]lap{{maxMs, true}, {1, true}, {23, true}}, openings), denied: true},
		{name: "zero opening", c: assignment(binding, 23, laps, zero), denied: true},
		{name: "same opening for two laps", c: assignment(binding, 23, laps, shared), denied: true},
		{name: "substitute same-total splits after committing", c: valid, change: func(c *lapCircuit) { c.Laps[0].Ms, c.Laps[1].Ms = 6, 6 }, denied: true},
		{name: "reorder a committed lap and its opening", c: valid, change: func(c *lapCircuit) { c.Laps[0], c.Laps[1] = c.Laps[1], c.Laps[0] }, denied: true},
		{name: "committed threshold cannot change even if the sum still qualifies", c: valid, change: func(c *lapCircuit) { c.ThresholdMs = 24 }, denied: true},
		{name: "committed context high half cannot change", c: valid, change: func(c *lapCircuit) { c.ContextHi = 0 }, denied: true},
		{name: "committed context low half cannot change", c: valid, change: func(c *lapCircuit) { c.ContextLo = 0 }, denied: true},
	} {
		t.Run(check.name, func(t *testing.T) {
			c := check.c
			if check.change != nil {
				check.change(&c)
			}
			witness, err := frontend.NewWitness(&c, ecc.BN254.ScalarField())
			if err != nil {
				t.Fatal("could not encode lap assignment")
			}
			err = cs.IsSolved(witness)
			if check.denied {
				var unsatisfied *constraintbn254.UnsatisfiedConstraintError
				if !errors.As(err, &unsatisfied) {
					t.Fatal("expected the lap statement to be unsatisfied")
				}
			} else if err != nil {
				t.Fatal("valid lap statement was unsatisfied")
			}
		})
	}
}

func TestNativeVerifierChecksPublicStatementWithoutOpenings(t *testing.T) {
	logger.Disable()
	cs, err := compileCircuit()
	if err != nil {
		t.Fatal(err)
	}
	pk, vk, err := groth16.Setup(cs)
	if err != nil {
		t.Fatal(err)
	}
	binding := [32]byte{2, 16: 9, 31: 4}
	openings, err := randomOpenings()
	if err != nil {
		t.Fatal(err)
	}
	c := assignment(binding, 23, [lapCount]lap{{5, true}, {7, true}, {11, true}}, openings)
	witness, err := frontend.NewWitness(&c, ecc.BN254.ScalarField())
	if err != nil {
		t.Fatal("could not encode valid lap assignment")
	}
	proof, err := groth16.Prove(cs, pk, witness)
	if err != nil {
		t.Fatal("could not prove equality")
	}
	public := statement(c, 23)
	if err := verifyNative(vk, proof, binding, public); err != nil {
		t.Fatal("native verifier refused the valid proof")
	}
	wrongThreshold := public
	wrongThreshold.ThresholdMs = "24"
	wrongLap := public
	wrongLap.Lap2Commitment = wrongLap.Lap1Commitment
	wrongContext := binding
	wrongContext[31]++
	for _, negative := range []struct {
		name    string
		binding [32]byte
		inputs  publicInputs
	}{
		{"threshold substitution", binding, wrongThreshold},
		{"lap substitution", binding, wrongLap},
		{"context substitution", wrongContext, public},
	} {
		t.Run(negative.name, func(t *testing.T) {
			if err := verifyNative(vk, proof, negative.binding, negative.inputs); err == nil {
				t.Fatal("native verifier accepted an altered statement")
			}
		})
	}
}
