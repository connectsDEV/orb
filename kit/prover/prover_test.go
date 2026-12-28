package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bn254/fp"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr"
	grothbn254 "github.com/consensys/gnark/backend/groth16/bn254"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/logger"
)

func newTestProver(t *testing.T) prover {
	t.Helper()
	logger.Disable()
	cs, err := compileCircuit()
	if err != nil {
		t.Fatal(err)
	}
	pk, vk, err := loadParameters(filepath.Join("..", "parameters", rules))
	if err != nil {
		t.Fatal(err)
	}
	return prover{circuit: cs, pk: pk, vk: vk, meetings: make(map[string]*sealedMeeting)}
}

func TestCircuitEnforcesOpeningsAndExactTally(t *testing.T) {
	logger.Disable()
	cs, err := compileCircuit()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		choices [seats]uint8
		outcome int
		alter   func(*verdictCircuit)
		valid   bool
	}{
		{name: "unique winner", choices: [seats]uint8{2, 1, 2, 2, 2, 0, 0}, outcome: 2, valid: true},
		{name: "skip leads", choices: [seats]uint8{0, 0, 2, 0, 2, 0, 2}, outcome: 0, valid: true},
		{name: "skip ties", choices: [seats]uint8{0, 1, 1, 0, 1, 0, 2}, outcome: 0, valid: true},
		{name: "targets tie", choices: [seats]uint8{2, 1, 1, 1, 2, 2, 0}, outcome: 0, valid: true},
		{name: "wrong outcome", choices: [seats]uint8{2, 1, 2, 2, 2, 0, 0}, outcome: 0},
		{name: "skip is not ignored", choices: [seats]uint8{0, 0, 2, 0, 2, 0, 2}, outcome: 2},
		{name: "tie is not broken by seat order", choices: [seats]uint8{2, 1, 1, 1, 2, 2, 0}, outcome: 1},
		{name: "self-vote despite correct opening", choices: [seats]uint8{1, 1, 1, 1, 2, 2, 2}, outcome: 1},
		{name: "non-seat despite correct opening", choices: [seats]uint8{8, 1, 1, 1, 2, 2, 2}, outcome: 0},
		{name: "forged context", choices: [seats]uint8{2, 1, 2, 2, 2, 0, 0}, outcome: 2, alter: func(c *verdictCircuit) { c.ContextHi = 123 }},
		{name: "changed opening", choices: [seats]uint8{2, 1, 2, 2, 2, 0, 0}, outcome: 2, alter: func(c *verdictCircuit) { c.Choices[0] = 3 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := sealedMeeting{context: [2]fr.Element{fr.NewElement(7), fr.NewElement(11)}, choices: tc.choices}
			for i, choice := range tc.choices {
				m.nonces[i] = fr.NewElement(uint64(101 + i))
				m.commitments[i] = commitment(m.context, i+1, choice, m.nonces[i])
			}
			c := m.assignment(tc.outcome)
			if tc.alter != nil {
				tc.alter(&c)
			}
			full, err := frontend.NewWitness(&c, ecc.BN254.ScalarField())
			if err != nil {
				t.Fatal(err)
			}
			if err := cs.IsSolved(full); (err == nil) != tc.valid {
				t.Fatalf("solved = %t, want %t (%v)", err == nil, tc.valid, err)
			}
		})
	}
}

func TestProtocolLocksSixAndConsumesWitness(t *testing.T) {
	p := newTestProver(t)
	const context = "ff00aaffff00aaffff00aaffff00aaff7000bbff7000bbff7000bbff7000bbff"
	const points = `{"1":2,"2":3,"3":2,"5":2,"6":0,"7":0}`
	request := func(raw string) json.RawMessage {
		t.Helper()
		var output bytes.Buffer
		if err := p.serve(strings.NewReader(raw+"\n"), &output); err != nil {
			t.Fatal(err)
		}
		if !json.Valid(output.Bytes()) {
			t.Fatalf("protocol did not return a single JSON value: %s", &output)
		}
		return output.Bytes()
	}
	rejected := func(raw string) {
		t.Helper()
		var reply struct {
			Error string `json:"error"`
		}
		if err := decodeRequest(request(raw), &reply); err != nil || reply.Error == "" {
			t.Fatalf("expected public error, got %#v (%v)", reply, err)
		}
	}
	sealRequest := `{"op":"seal","context":"` + context + `","points":` + points + `}`
	for _, bad := range []string{
		strings.Replace(sealRequest, `"3":2,`, "", 1),
		strings.Replace(sealRequest, `"1":2`, `"1":1`, 1),
		strings.Replace(sealRequest, `"1":2`, `"1":null`, 1),
		strings.Replace(sealRequest, `"1":2`, `"4":2`, 1),
		strings.Replace(sealRequest, context, strings.ToUpper(context), 1),
		sealRequest + ` {}`,
	} {
		rejected(bad)
	}
	seal := func() sealResult {
		t.Helper()
		var result sealResult
		if err := decodeRequest(request(sealRequest), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	locked := seal()
	finish := func(handle, outcome string) string {
		return `{"op":"prove","handle":"` + handle + `","finalChoice":2,"outcome":` + outcome + `}`
	}
	var proof proveResult
	if err := decodeRequest(request(finish(locked.Handle, "2")), &proof); err != nil {
		t.Fatal(err)
	}
	verifyProof(t, p.vk.(*grothbn254.VerifyingKey), proof.Proof, proof.PublicSignals)
	for i, signal := range []int{2, 3, 4, 6, 7, 8} {
		if proof.PublicSignals[signal] != locked.Commitments[i] {
			t.Fatalf("seal slot %d does not match proof signal %d", i, signal)
		}
	}
	var hi, lo big.Int
	hi.SetString(context[:32], 16)
	lo.SetString(context[32:], 16)
	if proof.PublicSignals[0] != hi.String() || proof.PublicSignals[1] != lo.String() || proof.PublicSignals[9] != "2" {
		t.Fatal("incorrect context or outcome signal")
	}
	rejected(finish(locked.Handle, "2"))

	wrongOutcome := seal()
	for i, commitment := range locked.Commitments {
		if commitment == wrongOutcome.Commitments[i] {
			t.Fatalf("reseal reused commitment for slot %d", i)
		}
	}
	rejected(finish(wrongOutcome.Handle, "0"))
	rejected(finish(wrongOutcome.Handle, "2"))

	discarded := seal()
	var result struct {
		Discarded bool `json:"discarded"`
	}
	if err := decodeRequest(request(`{"op":"discard","handle":"`+discarded.Handle+`"}`), &result); err != nil || !result.Discarded {
		t.Fatalf("discard failed: %#v (%v)", result, err)
	}
	rejected(finish(discarded.Handle, "2"))
}

func verifyProof(t *testing.T, vk *grothbn254.VerifyingKey, data json.RawMessage, signals [signalCount]string) {
	t.Helper()
	var proof struct {
		Protocol string       `json:"protocol"`
		Curve    string       `json:"curve"`
		A        [3]string    `json:"pi_a"`
		B        [3][2]string `json:"pi_b"`
		C        [3]string    `json:"pi_c"`
	}
	if err := decodeRequest(data, &proof); err != nil {
		t.Fatal(err)
	}
	if proof.Protocol != "groth16" || proof.Curve != "bn254" || proof.A[2] != "1" || proof.B[2] != [2]string{"1", "0"} || proof.C[2] != "1" {
		t.Fatal("unexpected proof encoding")
	}
	var parsed grothbn254.Proof
	for _, entry := range []struct {
		element *fp.Element
		decimal string
	}{
		{&parsed.Ar.X, proof.A[0]}, {&parsed.Ar.Y, proof.A[1]},
		{&parsed.Bs.X.A0, proof.B[0][0]}, {&parsed.Bs.X.A1, proof.B[0][1]},
		{&parsed.Bs.Y.A0, proof.B[1][0]}, {&parsed.Bs.Y.A1, proof.B[1][1]},
		{&parsed.Krs.X, proof.C[0]}, {&parsed.Krs.Y, proof.C[1]},
	} {
		if _, err := entry.element.SetString(entry.decimal); err != nil {
			t.Fatal(err)
		}
	}
	public := make(fr.Vector, signalCount)
	for i, signal := range signals {
		var n big.Int
		if _, ok := n.SetString(signal, 10); !ok || n.Sign() < 0 || n.Cmp(fr.Modulus()) >= 0 || n.String() != signal {
			t.Fatalf("noncanonical public signal at index %d", i)
		}
		public[i].SetBigInt(&n)
	}
	if err := grothbn254.Verify(&parsed, vk, public); err != nil {
		t.Fatal(err)
	}
	one := fr.One()
	for i := range public {
		public[i].Add(&public[i], &one)
		if err := grothbn254.Verify(&parsed, vk, public); err == nil {
			t.Fatalf("changing only public signal %d did not invalidate proof", i)
		}
		public[i].Sub(&public[i], &one)
	}
	tamperedProof := parsed
	tamperedProof.Ar = parsed.Krs
	if err := grothbn254.Verify(&tamperedProof, vk, public); err == nil {
		t.Fatal("changed proof verified")
	}
	wrongKey := *vk
	wrongKey.G2.Gamma, wrongKey.G2.Delta = vk.G2.Delta, vk.G2.Gamma
	if err := wrongKey.Precompute(); err != nil {
		t.Fatal(err)
	}
	if err := grothbn254.Verify(&parsed, &wrongKey, public); err == nil {
		t.Fatal("proof verified against a different key")
	}
}

func TestProtocolRecoversAfterAnOversizedLine(t *testing.T) {
	p := prover{}
	in := strings.NewReader(strings.Repeat(" ", 8192) + "{\"op\":\"discard\",\"handle\":\"x\"}\n{\"op\":\"discard\",\"handle\":\"y\"}")
	var output bytes.Buffer
	if err := p.serve(in, &output); err != nil {
		t.Fatal(err)
	}
	decoder := json.NewDecoder(&output)
	var first struct {
		Error string `json:"error"`
	}
	if err := decoder.Decode(&first); err != nil || first.Error == "" {
		t.Fatalf("oversized line did not get an error response: %#v (%v)", first, err)
	}
	var next struct {
		Discarded bool `json:"discarded"`
	}
	if err := decoder.Decode(&next); err != nil || !next.Discarded {
		t.Fatalf("next line did not get a response: %#v (%v)", next, err)
	}
}

func TestPinnedOfflineReceipt(t *testing.T) {
	_, vk, err := loadParameters(filepath.Join("..", "parameters", rules))
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join("..", "evidence", "local.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Format     string `json:"format"`
		GameID     string `json:"gameId"`
		RoomID     string `json:"roomId"`
		MeetingID  string `json:"meetingId"`
		Network    string `json:"networkPassphrase"`
		ContractID string `json:"contractId"`
		Rules      string `json:"rules"`
		proveResult
	}
	if err := decodeRequest(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.Format != "bagle/verdict/v1" || fixture.Network != "local" || fixture.ContractID != "local" || fixture.Rules != rules {
		t.Fatal("incorrect offline receipt metadata")
	}
	room, err := hex.DecodeString(fixture.RoomID)
	var meeting big.Int
	_, canonicalMeeting := meeting.SetString(fixture.MeetingID, 10)
	if err != nil || len(room) != 16 || hex.EncodeToString(room) != fixture.RoomID || !canonicalMeeting || meeting.Sign() <= 0 || meeting.String() != fixture.MeetingID || fixture.GameID == "" {
		t.Fatal("invalid fixture identifiers")
	}
	context, err := json.Marshal([]string{"bagle/ballot/v1", fixture.Network, fixture.ContractID, fixture.GameID, fixture.RoomID, fixture.MeetingID, fixture.Rules})
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(context)
	var scalar big.Int
	if fixture.PublicSignals[0] != scalar.SetBytes(digest[:16]).String() || fixture.PublicSignals[1] != scalar.SetBytes(digest[16:]).String() {
		t.Fatal("fixture proof does not bind receipt context")
	}
	verifyProof(t, vk.(*grothbn254.VerifyingKey), fixture.Proof, fixture.PublicSignals)
}

func TestSetupNeverOverwritesExistingDirectory(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, provingKeyFile)
	if err := os.WriteFile(path, []byte("existing"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := setup(dir); err == nil {
		t.Fatal("setup accepted existing directory")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "existing" {
		t.Fatalf("setup modified existing files: %q (%v)", data, err)
	}
}
