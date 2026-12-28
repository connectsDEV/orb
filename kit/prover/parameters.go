package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/consensys/gnark-crypto/ecc"
	curve "github.com/consensys/gnark-crypto/ecc/bn254"
	"github.com/consensys/gnark/backend/groth16"
	grothbn254 "github.com/consensys/gnark/backend/groth16/bn254"
	gnarktosnarkjs "github.com/mysteryon88/gnark-to-snarkjs"
)

const (
	provingKeyFile      = "pk.bin"
	verificationKeyFile = "verification_key.json"
	contractKeyFile     = "vk-contract.json"
	manifestFile        = "manifest.json"
)

type parameterManifest struct {
	Rules  string            `json:"rules"`
	SHA256 map[string]string `json:"sha256"`
}

type contractKey struct {
	Alpha string   `json:"alpha"`
	Beta  string   `json:"beta"`
	Gamma string   `json:"gamma"`
	Delta string   `json:"delta"`
	IC    []string `json:"ic"`
}

func g1Hex(p *curve.G1Affine) string {
	data := p.RawBytes()
	return hex.EncodeToString(data[:])
}

func g2Hex(p *curve.G2Affine) string {
	// Uncompressed BN254 uses big-endian x.c1, x.c0, y.c1, y.c0,
	// matching Soroban rather than snarkjs's c0,c1 coordinate pairs.
	data := p.RawBytes()
	return hex.EncodeToString(data[:])
}

func exportContractKey(key *grothbn254.VerifyingKey, writer io.Writer) error {
	if len(key.G1.K) != signalCount+1 || len(key.CommitmentKeys) != 0 {
		return errors.New("unexpected verifier key shape")
	}
	data := contractKey{
		Alpha: g1Hex(&key.G1.Alpha), Beta: g2Hex(&key.G2.Beta),
		Gamma: g2Hex(&key.G2.Gamma), Delta: g2Hex(&key.G2.Delta),
		IC: make([]string, len(key.G1.K)),
	}
	for i := range data.IC {
		data.IC[i] = g1Hex(&key.G1.K[i])
	}
	enc := json.NewEncoder(writer)
	enc.SetIndent("", "  ")
	return enc.Encode(data)
}

func setPoint(point interface{ SetBytes([]byte) (int, error) }, text string, size int) error {
	data, err := hex.DecodeString(text)
	if err != nil || len(data) != size || data[0]&0xc0 != 0 {
		return errors.New("invalid uncompressed BN254 point")
	}
	if n, err := point.SetBytes(data); err != nil || n != size {
		return errors.New("invalid uncompressed BN254 point")
	}
	return nil
}

func parseContractKey(data []byte) (*grothbn254.VerifyingKey, error) {
	var wire contractKey
	if err := json.Unmarshal(data, &wire); err != nil {
		return nil, err
	}
	if len(wire.IC) != signalCount+1 {
		return nil, errors.New("incorrect public input key length")
	}
	var key grothbn254.VerifyingKey
	if err := setPoint(&key.G1.Alpha, wire.Alpha, curve.SizeOfG1AffineUncompressed); err != nil {
		return nil, err
	}
	for _, entry := range []struct {
		point *curve.G2Affine
		text  string
	}{
		{&key.G2.Beta, wire.Beta}, {&key.G2.Gamma, wire.Gamma}, {&key.G2.Delta, wire.Delta},
	} {
		if err := setPoint(entry.point, entry.text, curve.SizeOfG2AffineUncompressed); err != nil {
			return nil, err
		}
	}
	key.G1.K = make([]curve.G1Affine, len(wire.IC))
	for i, text := range wire.IC {
		if err := setPoint(&key.G1.K[i], text, curve.SizeOfG1AffineUncompressed); err != nil {
			return nil, err
		}
	}
	return &key, key.Precompute()
}

func setup(dir string) (err error) {
	if err := os.MkdirAll(filepath.Dir(dir), 0755); err != nil {
		return err
	}
	// Reserve a genuinely new directory before drawing the setup randomness.
	if err := os.Mkdir(dir, 0755); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(dir)
		}
	}()
	circuit, err := compileCircuit()
	if err != nil {
		return err
	}
	pk, vk, err := groth16.Setup(circuit)
	if err != nil {
		return err
	}
	manifest := parameterManifest{Rules: rules, SHA256: make(map[string]string, 3)}
	for _, file := range []struct {
		name  string
		write func(io.Writer) error
	}{
		{provingKeyFile, func(w io.Writer) error { _, err := pk.WriteTo(w); return err }},
		{verificationKeyFile, func(w io.Writer) error { return gnarktosnarkjs.ExportVerifyingKey(vk, w) }},
		{contractKeyFile, func(w io.Writer) error { return exportContractKey(vk.(*grothbn254.VerifyingKey), w) }},
	} {
		f, err := os.OpenFile(filepath.Join(dir, file.name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
		if err != nil {
			return err
		}
		hash := sha256.New()
		writer := bufio.NewWriter(io.MultiWriter(f, hash))
		if err := errors.Join(file.write(writer), writer.Flush(), f.Close()); err != nil {
			return err
		}
		manifest.SHA256[file.name] = hex.EncodeToString(hash.Sum(nil))
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, manifestFile), append(data, '\n'), 0644)
}

func loadParameters(dir string) (groth16.ProvingKey, groth16.VerifyingKey, error) {
	data, err := os.ReadFile(filepath.Join(dir, manifestFile))
	if err != nil {
		return nil, nil, err
	}
	var manifest parameterManifest
	if err := json.Unmarshal(data, &manifest); err != nil {
		return nil, nil, err
	}
	if manifest.Rules != rules || len(manifest.SHA256) != 3 {
		return nil, nil, errors.New("incorrect parameter manifest")
	}
	read := func(name string) ([]byte, error) {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return nil, err
		}
		digest := sha256.Sum256(data)
		if hex.EncodeToString(digest[:]) != manifest.SHA256[name] {
			return nil, fmt.Errorf("parameter digest mismatch: %s", name)
		}
		return data, nil
	}
	contract, err := read(contractKeyFile)
	if err != nil {
		return nil, nil, err
	}
	vk, err := parseContractKey(contract)
	if err != nil {
		return nil, nil, err
	}
	snarkjs, err := read(verificationKeyFile)
	if err != nil {
		return nil, nil, err
	}
	var exported bytes.Buffer
	if err := gnarktosnarkjs.ExportVerifyingKey(vk, &exported); err != nil {
		return nil, nil, err
	}
	if !bytes.Equal(exported.Bytes(), snarkjs) {
		return nil, nil, errors.New("verification keys disagree")
	}
	encoded, err := read(provingKeyFile)
	if err != nil {
		return nil, nil, err
	}
	pk := groth16.NewProvingKey(ecc.BN254)
	reader := bytes.NewReader(encoded)
	if _, err := pk.ReadFrom(reader); err != nil {
		return nil, nil, err
	}
	if reader.Len() != 0 {
		return nil, nil, errors.New("unexpected trailing proving key data")
	}
	return pk, vk, nil
}
