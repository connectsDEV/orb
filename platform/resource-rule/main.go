package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr"
	fieldmimc "github.com/consensys/gnark-crypto/ecc/bn254/fr/mimc"
	"github.com/consensys/gnark/backend/groth16"
	"github.com/consensys/gnark/constraint"
	constraintbn254 "github.com/consensys/gnark/constraint/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"github.com/consensys/gnark/logger"
	gnarktosnarkjs "github.com/mysteryon88/gnark-to-snarkjs"
)

//go:embed circuit.go
var circuitSource string

type inputLimit struct {
	Name string `json:"name"`
	Min  string `json:"min"`
	Max  string `json:"max"`
}

type definition struct {
	RuleID       string        `json:"ruleId"`
	Version      int           `json:"version"`
	SourceSHA256 string        `json:"sourceSha256"`
	SetupID      string        `json:"setupId"`
	PublicInputs [2]inputLimit `json:"publicInputs"`
}

type publicInputs struct {
	BudgetUnits string `json:"budgetUnits"`
	Commitment  string `json:"commitment"`
}

type fixtureMetrics struct {
	Status             string  `json:"status"`
	Constraints        int     `json:"constraints"`
	CompileMs          float64 `json:"compileMs"`
	SetupMs            float64 `json:"setupMs"`
	ProveMs            float64 `json:"proveMs"`
	VerifyMs           float64 `json:"verifyMs"`
	KeyBytes           int     `json:"keyBytes"`
	ProofBytes         int     `json:"proofBytes"`
	OverBudgetRejected bool    `json:"overBudgetRejected"`
}

func compileCircuit() (constraint.ConstraintSystem, error) {
	return frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &budgetCircuit{})
}

func assignment(binding [32]byte, budget, materials, operations uint64, salt fr.Element) (budgetCircuit, publicInputs) {
	var tag, hi, lo, limit, m, o fr.Element
	tag.SetBytes([]byte(domain))
	hi.SetBytes(binding[:16])
	lo.SetBytes(binding[16:])
	limit.SetUint64(budget)
	m.SetUint64(materials)
	o.SetUint64(operations)
	commitment := fieldmimc.NewFieldHasher().SumElements([]fr.Element{tag, hi, lo, limit, m, o, salt})
	var scalar big.Int
	return budgetCircuit{ContextHi: hi, ContextLo: lo, BudgetUnits: limit, Commitment: commitment, Materials: m, Operations: o, Salt: salt},
		publicInputs{BudgetUnits: strconv.FormatUint(budget, 10), Commitment: commitment.BigInt(&scalar).String()}
}

func readBinding(in io.Reader) (binding [32]byte, err error) {
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 128), 128)
	if !scanner.Scan() {
		return binding, errors.New("expected a binding digest on stdin")
	}
	line := scanner.Bytes()
	if len(line) != hex.EncodedLen(len(binding)) {
		return binding, errors.New("expected a canonical SHA-256 binding digest")
	}
	for _, c := range line {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return binding, errors.New("expected a canonical SHA-256 binding digest")
		}
	}
	_, err = hex.Decode(binding[:], line)
	return binding, err
}

func randomSalt() (fr.Element, error) {
	for {
		var salt fr.Element
		if _, err := salt.SetRandom(); err != nil {
			return fr.Element{}, errors.New("could not generate fixture salt")
		}
		if !salt.IsZero() {
			return salt, nil
		}
	}
}

func milliseconds(start time.Time) float64 {
	return float64(time.Since(start)) / float64(time.Millisecond)
}

func writeJSON(path string, contents any) error {
	data, err := json.MarshalIndent(contents, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(data, '\n'), 0o600)
}

// This ceremony is ephemeral: setup/proving material and openings never leave this process.
func fixture(dir string, in io.Reader, out io.Writer) error {
	if err := os.Mkdir(dir, 0o700); err != nil {
		return err
	}
	var stats fixtureMetrics
	start := time.Now()
	cs, err := compileCircuit()
	if err != nil {
		return err
	}
	stats.CompileMs = milliseconds(start)
	stats.Constraints = cs.GetNbConstraints()
	start = time.Now()
	pk, vk, err := groth16.Setup(cs)
	if err != nil {
		return err
	}
	stats.SetupMs = milliseconds(start)
	var keyJSON bytes.Buffer
	if err := gnarktosnarkjs.ExportVerifyingKey(vk, &keyJSON); err != nil {
		return err
	}
	stats.KeyBytes = keyJSON.Len()
	if err := os.WriteFile(filepath.Join(dir, "verification-key.json"), keyJSON.Bytes(), 0o600); err != nil {
		return err
	}
	source := sha256.Sum256([]byte(strings.ReplaceAll(circuitSource, "\r\n", "\n")))
	key := sha256.Sum256(keyJSON.Bytes())
	maxScalar := new(big.Int).Sub(fr.Modulus(), big.NewInt(1))
	manifest := definition{
		RuleID:       ruleID,
		Version:      version,
		SourceSHA256: hex.EncodeToString(source[:]),
		SetupID:      "ephemeral-" + hex.EncodeToString(key[:]),
		PublicInputs: [2]inputLimit{{"budgetUnits", "0", strconv.FormatUint(maxUnits, 10)}, {"commitment", "0", maxScalar.String()}},
	}
	if err := writeJSON(filepath.Join(dir, "definition.json"), manifest); err != nil {
		return err
	}
	// The verifier must pin the key and bind a scope before we receive its digest.
	if _, err := fmt.Fprintln(out, `{"status":"ready"}`); err != nil {
		return err
	}
	binding, err := readBinding(in)
	if err != nil {
		return err
	}

	// Choose a fresh private split at the maximum supported budget.
	var split [4]byte
	rand.Read(split[:])
	materials := uint64(binary.BigEndian.Uint32(split[:]))
	salt, err := randomSalt()
	if err != nil {
		return err
	}
	boundary, inputs := assignment(binding, maxUnits, materials, maxUnits-materials, salt)
	full, err := frontend.NewWitness(&boundary, ecc.BN254.ScalarField())
	if err != nil {
		return errors.New("could not encode fixture witness")
	}
	start = time.Now()
	proof, err := groth16.Prove(cs, pk, full)
	if err != nil {
		return errors.New("boundary proof failed")
	}
	stats.ProveMs = milliseconds(start)
	public, err := full.Public()
	if err != nil {
		return errors.New("could not extract public inputs")
	}
	start = time.Now()
	if err := groth16.Verify(proof, vk, public); err != nil {
		return errors.New("native verifier refused the boundary proof")
	}
	stats.VerifyMs = milliseconds(start)

	negativeSalt, err := randomSalt()
	if err != nil {
		return err
	}
	// Each private quantity is representable but their sum is one over the cap.
	overMaterials := materials | 1
	over, _ := assignment(binding, maxUnits, overMaterials, maxUnits+1-overMaterials, negativeSalt)
	invalid, err := frontend.NewWitness(&over, ecc.BN254.ScalarField())
	if err != nil {
		return errors.New("could not encode negative fixture witness")
	}
	var constraintErr *constraintbn254.UnsatisfiedConstraintError
	if _, err := groth16.Prove(cs, pk, invalid); !errors.As(err, &constraintErr) {
		return errors.New("prover did not reject the over-budget opening as unsatisfied")
	}
	stats.OverBudgetRejected = true

	var proofJSON bytes.Buffer
	if err := gnarktosnarkjs.ExportProof(proof, nil, &proofJSON); err != nil {
		return err
	}
	stats.ProofBytes = proofJSON.Len()
	if err := os.WriteFile(filepath.Join(dir, "proof.json"), proofJSON.Bytes(), 0o600); err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(dir, "public-inputs.json"), inputs); err != nil {
		return err
	}
	stats.Status = "proved"
	return json.NewEncoder(out).Encode(stats)
}

func run(args []string, in io.Reader, out io.Writer) error {
	const usage = "usage: resource-rule fixture --out <new-public-directory>"
	if len(args) == 0 || args[0] != "fixture" {
		return errors.New(usage)
	}
	options := flag.NewFlagSet("fixture", flag.ContinueOnError)
	options.SetOutput(io.Discard)
	dir := options.String("out", "", "fresh public output directory")
	if err := options.Parse(args[1:]); err != nil || *dir == "" || options.NArg() != 0 {
		return errors.New(usage)
	}
	return fixture(*dir, in, out)
}

func main() {
	// Normal library diagnostics are neither part of the IPC nor safe to publish.
	logger.Disable()
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
