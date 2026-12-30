package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"slices"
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

// A trusted local caller supplies completed laps on stdin, never via arguments or public files.
type request struct {
	Binding     string
	ThresholdMs int64
	Laps        []lap
}

type lap struct {
	Ms        int64
	Completed bool
}

var errPrivateRequest = errors.New("invalid private lap request")

type privateField struct {
	name   string
	target any
}

func (r *request) UnmarshalJSON(data []byte) error {
	return decodePrivateObject(data, privateField{"binding", &r.Binding},
		privateField{"thresholdMs", &r.ThresholdMs}, privateField{"laps", &r.Laps})
}

func (l *lap) UnmarshalJSON(data []byte) error {
	return decodePrivateObject(data, privateField{"ms", &l.Ms}, privateField{"completed", &l.Completed})
}

func decodePrivateObject(data []byte, fields ...privateField) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	if start, err := decoder.Token(); err != nil || start != json.Delim('{') {
		return errPrivateRequest
	}
	var seen uint
	for decoder.More() {
		offset := decoder.InputOffset()
		key, err := decoder.Token()
		name, ok := key.(string)
		// Token normalizes escaped names. Inspect the original bytes as well.
		if err != nil || !ok || bytes.ContainsRune(data[offset:decoder.InputOffset()], '\\') {
			return errPrivateRequest
		}
		field := slices.IndexFunc(fields, func(candidate privateField) bool { return candidate.name == name })
		if field < 0 || seen&(1<<field) != 0 {
			return errPrivateRequest
		}
		seen |= 1 << field
		if err := decoder.Decode(fields[field].target); err != nil {
			return errPrivateRequest
		}
	}
	if end, err := decoder.Token(); err != nil || end != json.Delim('}') {
		return errPrivateRequest
	}
	return nil
}

type publicInputs struct {
	ThresholdMs    string `json:"thresholdMs"`
	Lap1Commitment string `json:"lap1Commitment"`
	Lap2Commitment string `json:"lap2Commitment"`
	Lap3Commitment string `json:"lap3Commitment"`
}

type proofStatus struct {
	Status string `json:"status"`
}

type inputLimit struct {
	Name string `json:"name"`
	Min  string `json:"min"`
	Max  string `json:"max"`
}

type definition struct {
	RuleID       string                   `json:"ruleId"`
	Version      int                      `json:"version"`
	SourceSHA256 string                   `json:"sourceSha256"`
	SetupID      string                   `json:"setupId"`
	PublicInputs [lapCount + 1]inputLimit `json:"publicInputs"`
}

func compileCircuit() (constraint.ConstraintSystem, error) {
	return frontend.Compile(ecc.BN254.ScalarField(), r1cs.NewBuilder, &lapCircuit{})
}

func context(binding [32]byte) (hi, lo fr.Element) {
	hi.SetBytes(binding[:16])
	lo.SetBytes(binding[16:])
	return
}

func assignment(binding [32]byte, threshold int64, laps [lapCount]lap, openings [lapCount]fr.Element) lapCircuit {
	hi, lo := context(binding)
	var tag, limit fr.Element
	tag.SetBytes([]byte(domain))
	limit.SetInt64(threshold)
	c := lapCircuit{ContextHi: hi, ContextLo: lo, ThresholdMs: threshold}
	hash := fieldmimc.NewFieldHasher()
	for i, lap := range laps {
		var ordinal, ms fr.Element
		ordinal.SetUint64(uint64(i + 1))
		ms.SetInt64(lap.Ms)
		completed := 0
		if lap.Completed {
			completed = 1
		}
		c.Laps[i] = privateLap{Ms: lap.Ms, Completed: completed, Opening: openings[i]}
		hash.Reset()
		c.Commitments[i] = hash.SumElements([]fr.Element{tag, hi, lo, limit, ordinal, ms, openings[i]})
	}
	return c
}

func randomOpenings() ([lapCount]fr.Element, error) {
	var openings [lapCount]fr.Element
	for i := range openings {
		for {
			if _, err := openings[i].SetRandom(); err != nil {
				return openings, errors.New("could not generate private lap openings")
			}
			valid := !openings[i].IsZero()
			for j := range i {
				valid = valid && openings[i] != openings[j]
			}
			if valid {
				break
			}
		}
	}
	return openings, nil
}

func statement(c lapCircuit, threshold int64) publicInputs {
	var integer big.Int
	var commitments [lapCount]string
	for i, commitment := range c.Commitments {
		element := commitment.(fr.Element)
		commitments[i] = element.BigInt(&integer).String()
	}
	return publicInputs{strconv.FormatInt(threshold, 10), commitments[0], commitments[1], commitments[2]}
}

func verifyNative(vk groth16.VerifyingKey, proof groth16.Proof, binding [32]byte, inputs publicInputs) error {
	hi, lo := context(binding)
	public := lapCircuit{ContextHi: hi, ContextLo: lo, ThresholdMs: inputs.ThresholdMs,
		Commitments: [lapCount]frontend.Variable{inputs.Lap1Commitment, inputs.Lap2Commitment, inputs.Lap3Commitment}}
	witness, err := frontend.NewWitness(&public, ecc.BN254.ScalarField(), frontend.PublicOnly())
	if err != nil {
		return err
	}
	return groth16.Verify(proof, vk, witness)
}

func milliseconds(start time.Time) float64 {
	return float64(time.Since(start)) / float64(time.Millisecond)
}

func publishSetup(dir string, key []byte) error {
	if err := os.Mkdir(dir, 0o700); err != nil {
		return errors.New("expected a fresh public setup directory")
	}
	source := sha256.Sum256([]byte(strings.ReplaceAll(circuitSource, "\r\n", "\n")))
	keyDigest := sha256.Sum256(key)
	scalar := new(big.Int).Sub(fr.Modulus(), big.NewInt(1)).String()
	manifest := definition{RuleID: ruleID, Version: version, SourceSHA256: hex.EncodeToString(source[:]),
		SetupID: "ephemeral-" + hex.EncodeToString(keyDigest[:]),
		PublicInputs: [lapCount + 1]inputLimit{
			{"thresholdMs", "3", strconv.FormatUint(maxMs, 10)},
			{"lap1Commitment", "0", scalar}, {"lap2Commitment", "0", scalar}, {"lap3Commitment", "0", scalar},
		}}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "definition.json"), append(data, '\n'), 0o600); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "verification-key.json"), key, 0o600)
}

func prove(cs constraint.ConstraintSystem, pk groth16.ProvingKey, vk groth16.VerifyingKey, req request, out *json.Encoder) error {
	var binding [32]byte
	if len(req.Binding) != hex.EncodedLen(len(binding)) || strings.ContainsAny(req.Binding, "ABCDEF") {
		return errors.New("expected a canonical binding digest")
	}
	if _, err := hex.Decode(binding[:], []byte(req.Binding)); err != nil {
		return errors.New("expected a canonical binding digest")
	}
	if len(req.Laps) != lapCount {
		return out.Encode(proofStatus{"rejected"})
	}
	openings, err := randomOpenings()
	if err != nil {
		return err
	}
	c := assignment(binding, req.ThresholdMs, [lapCount]lap(req.Laps), openings)
	witness, err := frontend.NewWitness(&c, ecc.BN254.ScalarField())
	if err != nil {
		return errors.New("could not encode private lap inputs")
	}
	start := time.Now()
	proof, err := groth16.Prove(cs, pk, witness)
	proveMs := milliseconds(start)
	if err != nil {
		var unsatisfied *constraintbn254.UnsatisfiedConstraintError
		if errors.As(err, &unsatisfied) {
			return out.Encode(proofStatus{"rejected"})
		}
		return errors.New("lap proof failed")
	}
	var memory runtime.MemStats
	runtime.ReadMemStats(&memory)
	inputs := statement(c, req.ThresholdMs)
	start = time.Now()
	if err := verifyNative(vk, proof, binding, inputs); err != nil {
		return errors.New("native verifier rejected the proof")
	}
	nativeVerifyMs := milliseconds(start)
	var proofJSON bytes.Buffer
	if err := gnarktosnarkjs.ExportProof(proof, nil, &proofJSON); err != nil {
		return errors.New("could not export the lap proof")
	}
	return out.Encode(struct {
		Status         string          `json:"status"`
		PublicInputs   publicInputs    `json:"publicInputs"`
		Proof          json.RawMessage `json:"proof"`
		ProveMs        float64         `json:"proveMs"`
		NativeVerifyMs float64         `json:"nativeVerifyMs"`
		GoSysBytes     uint64          `json:"goSysBytes"`
	}{"proved", inputs, proofJSON.Bytes(), proveMs, nativeVerifyMs, memory.Sys})
}

func run(args []string, in io.Reader, out io.Writer) error {
	const usage = "usage: lap-rule prove --out <new-public-setup-directory>"
	if len(args) == 0 || args[0] != "prove" {
		return errors.New(usage)
	}
	options := flag.NewFlagSet("prove", flag.ContinueOnError)
	options.SetOutput(io.Discard)
	dir := options.String("out", "", "fresh public setup directory")
	if err := options.Parse(args[1:]); err != nil || *dir == "" || options.NArg() != 0 {
		return errors.New(usage)
	}
	start := time.Now()
	cs, err := compileCircuit()
	if err != nil {
		return errors.New("could not compile the lap circuit")
	}
	compileMs := milliseconds(start)
	start = time.Now()
	pk, vk, err := groth16.Setup(cs)
	if err != nil {
		return errors.New("could not create the local lap setup")
	}
	setupMs := milliseconds(start)
	var key bytes.Buffer
	if err := gnarktosnarkjs.ExportVerifyingKey(vk, &key); err != nil {
		return errors.New("could not export the lap verification key")
	}
	if err := publishSetup(*dir, key.Bytes()); err != nil {
		return err
	}
	encoder := json.NewEncoder(out)
	if err := encoder.Encode(struct {
		Status      string  `json:"status"`
		Constraints int     `json:"constraints"`
		CompileMs   float64 `json:"compileMs"`
		SetupMs     float64 `json:"setupMs"`
		KeyBytes    int     `json:"keyBytes"`
	}{"ready", cs.GetNbConstraints(), compileMs, setupMs, key.Len()}); err != nil {
		return err
	}
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 4096), 4096)
	for scanner.Scan() {
		var req request
		if err := json.Unmarshal(scanner.Bytes(), &req); err != nil {
			return errPrivateRequest
		}
		if err := prove(cs, pk, vk, req, encoder); err != nil {
			return err
		}
	}
	if scanner.Err() != nil {
		return errors.New("could not read bounded private lap requests")
	}
	return nil
}

func main() {
	// Library diagnostics may contain private values; never expose them on this boundary.
	logger.Disable()
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
