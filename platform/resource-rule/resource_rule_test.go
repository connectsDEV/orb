package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr"
	constraintbn254 "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/logger"
)

func TestResourceBudgetLimits(t *testing.T) {
	logger.Disable()
	cs, err := compileCircuit()
	if err != nil {
		t.Fatal(err)
	}
	context := [32]byte{2, 16: 9, 31: 4}
	var salt fr.Element
	salt.SetUint64(131)
	for _, check := range []struct {
		name                         string
		budget, material, operations uint64
		change                       func(*budgetCircuit)
		refused                      bool
	}{
		{name: "zero budget and zero use"},
		{name: "below budget", budget: 9, material: 3, operations: 5},
		{name: "exact maximum boundary", budget: 4294967295, material: 2147483648, operations: 2147483647},
		{name: "sum exceeds maximum by one", budget: 4294967295, material: 2147483648, operations: 2147483648, refused: true},
		{name: "positive use on zero budget", operations: 1, refused: true},
		{name: "budget outside uint32", budget: 4294967296, material: 1, refused: true},
		{name: "materials outside uint32", budget: 4294967295, material: 4294967296, refused: true},
		{name: "operations outside uint32", budget: 4294967295, operations: 4294967296, refused: true},
		{name: "opening cannot move to another first context half", budget: 8, material: 3, operations: 5, change: func(c *budgetCircuit) { c.ContextHi = 2 }, refused: true},
		{name: "opening cannot move to another second context half", budget: 8, material: 3, operations: 5, change: func(c *budgetCircuit) { c.ContextLo = 9 }, refused: true},
		{name: "different split for same total", budget: 8, material: 3, operations: 5, change: func(c *budgetCircuit) { c.Materials, c.Operations = 4, 4 }, refused: true},
		{name: "budget changed to another in-range value", budget: 8, material: 3, operations: 5, change: func(c *budgetCircuit) { c.BudgetUnits = 9 }, refused: true},
	} {
		t.Run(check.name, func(t *testing.T) {
			opening, _ := assignment(context, check.budget, check.material, check.operations, salt)
			if check.change != nil {
				check.change(&opening)
			}
			witness, err := frontend.NewWitness(&opening, ecc.BN254.ScalarField())
			if err != nil {
				t.Fatal("could not encode test opening")
			}
			err = cs.IsSolved(witness)
			if check.refused {
				var unsatisfied *constraintbn254.UnsatisfiedConstraintError
				if !errors.As(err, &unsatisfied) {
					t.Fatal("expected an unsatisfied constraint")
				}
			} else if err != nil {
				t.Fatal("a valid budget opening was refused")
			}
		})
	}
}

func TestFixtureExportsOnlyPublicFiles(t *testing.T) {
	logger.Disable()
	outDir := filepath.Join(t.TempDir(), "public")
	var stdout bytes.Buffer
	binding := strings.Repeat("f1e2d3c4", 8) + "\n"
	if err := run([]string{"fixture", "--out", outDir}, strings.NewReader(binding), &stdout); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(outDir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	if want := []string{"definition.json", "proof.json", "public-inputs.json", "verification-key.json"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("unexpected files in public export: %v", names)
	}
	for _, artifact := range []struct {
		name string
		keys []string
	}{
		{"definition.json", []string{"ruleId", "version", "sourceSha256", "setupId", "publicInputs"}},
		{"verification-key.json", []string{"protocol", "curve", "nPublic", "vk_alpha_1", "vk_beta_2", "vk_gamma_2", "vk_delta_2", "vk_alphabeta_12", "IC"}},
		{"proof.json", []string{"protocol", "curve", "pi_a", "pi_b", "pi_c"}},
		{"public-inputs.json", []string{"budgetUnits", "commitment"}},
	} {
		data, err := os.ReadFile(filepath.Join(outDir, artifact.name))
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(data, &fields); err != nil || len(fields) != len(artifact.keys) {
			t.Fatalf("unexpected public JSON schema in %s", artifact.name)
		}
		for _, key := range artifact.keys {
			if _, ok := fields[key]; !ok {
				t.Fatalf("missing %s in %s", key, artifact.name)
			}
		}
	}
	lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(lines) != 2 || lines[0] != `{"status":"ready"}` {
		t.Fatal("fixture did not use the two-stage public exchange")
	}
	var outcome fixtureMetrics
	decoder := json.NewDecoder(strings.NewReader(lines[1]))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&outcome); err != nil || outcome.Status != "proved" || !outcome.OverBudgetRejected {
		t.Fatal("fixture did not prove the boundary and refuse its invalid control")
	}
}
