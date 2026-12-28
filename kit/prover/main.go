package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"strings"

	"github.com/consensys/gnark-crypto/ecc"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr"
	"github.com/consensys/gnark-crypto/ecc/bn254/fr/mimc"
	"github.com/consensys/gnark/backend/groth16"
	"github.com/consensys/gnark/constraint"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/logger"
	gnarktosnarkjs "github.com/mysteryon88/gnark-to-snarkjs"
)

type sealedMeeting struct {
	context     [2]fr.Element
	commitments [seats]fr.Element
	choices     [seats]uint8
	nonces      [seats]fr.Element
}

func (m *sealedMeeting) commit(seat int, choice uint8) {
	var nonce [16]byte
	rand.Read(nonce[:])
	i := seat - 1
	m.choices[i] = choice
	m.nonces[i].SetBytes(nonce[:])
	m.commitments[i] = commitment(m.context, seat, choice, m.nonces[i])
}

func commitment(context [2]fr.Element, seat int, choice uint8, nonce fr.Element) fr.Element {
	return mimc.NewFieldHasher().SumElements([]fr.Element{
		context[0], context[1], fr.NewElement(uint64(seat)), fr.NewElement(uint64(choice)), nonce,
	})
}

func (m *sealedMeeting) assignment(outcome int) verdictCircuit {
	c := verdictCircuit{ContextHi: m.context[0], ContextLo: m.context[1], Outcome: outcome}
	for i := range m.choices {
		c.Commitments[i], c.Choices[i], c.Nonces[i] = m.commitments[i], m.choices[i], m.nonces[i]
	}
	return c
}

func validChoice(choice, seat int) bool {
	return choice >= 0 && choice <= seats && choice != seat
}

func tally(choices [seats]uint8) int {
	var counts [seats + 1]int
	for _, choice := range choices {
		counts[choice]++
	}
	winner, best := 0, counts[0]
	for target := 1; target <= seats; target++ {
		if counts[target] > best {
			winner, best = target, counts[target]
		} else if counts[target] == best {
			winner = 0
		}
	}
	return winner
}

type prover struct {
	circuit  constraint.ConstraintSystem
	pk       groth16.ProvingKey
	vk       groth16.VerifyingKey
	meetings map[string]*sealedMeeting
}

type sealResult struct {
	Handle      string            `json:"handle"`
	Commitments [seats - 1]string `json:"commitments"`
}

type proveResult struct {
	Proof         json.RawMessage     `json:"proof"`
	PublicSignals [signalCount]string `json:"publicSignals"`
}

func (p *prover) seal(context string, points map[string]*int) (sealResult, error) {
	var result sealResult
	var digest [32]byte
	if len(context) != hex.EncodedLen(len(digest)) || context != strings.ToLower(context) {
		return result, errors.New("invalid context")
	}
	if _, err := hex.Decode(digest[:], []byte(context)); err != nil {
		return result, errors.New("invalid context")
	}
	if len(points) != seats-1 {
		return result, errors.New("expected points for exactly seats 1, 2, 3, 5, 6, 7")
	}
	var meeting sealedMeeting
	meeting.context[0].SetBytes(digest[:16])
	meeting.context[1].SetBytes(digest[16:])
	j := 0
	var scalar big.Int
	for seat := 1; seat <= seats; seat++ {
		if seat == finalSeat {
			continue
		}
		choice := points[string(rune('0'+seat))]
		if choice == nil || !validChoice(*choice, seat) {
			return result, errors.New("missing or illegal sealed choice")
		}
		meeting.commit(seat, uint8(*choice))
		result.Commitments[j] = meeting.commitments[seat-1].BigInt(&scalar).String()
		j++
	}
	var token [32]byte
	rand.Read(token[:])
	result.Handle = hex.EncodeToString(token[:])
	p.meetings[result.Handle] = &meeting
	return result, nil
}

func (p *prover) prove(handle string, choice, outcome int) (proveResult, error) {
	var result proveResult
	meeting, exists := p.meetings[handle]
	if !exists {
		return result, errors.New("unknown or consumed meeting handle")
	}
	// A request to finish is terminal, even if the host's claimed result is wrong.
	p.discard(handle)
	defer func() { *meeting = sealedMeeting{} }()
	if !validChoice(choice, finalSeat) || outcome < 0 || outcome > seats {
		return result, errors.New("illegal final choice or outcome")
	}
	meeting.commit(finalSeat, uint8(choice))
	if tally(meeting.choices) != outcome {
		return result, errors.New("claimed outcome does not match locked choices")
	}
	assignment := meeting.assignment(outcome)
	full, err := frontend.NewWitness(&assignment, ecc.BN254.ScalarField())
	if err != nil {
		return result, errors.New("could not encode witness")
	}
	proof, err := groth16.Prove(p.circuit, p.pk, full)
	if err != nil {
		return result, errors.New("could not prove verdict")
	}
	public, err := full.Public()
	if err != nil || groth16.Verify(proof, p.vk, public) != nil {
		return result, errors.New("generated proof failed verification")
	}
	var scalar big.Int
	signals := public.Vector().(fr.Vector)
	for i := range result.PublicSignals {
		result.PublicSignals[i] = signals[i].BigInt(&scalar).String()
	}
	var encoded bytes.Buffer
	if err := gnarktosnarkjs.ExportProof(proof, nil, &encoded); err != nil {
		return result, errors.New("could not export verdict proof")
	}
	result.Proof = encoded.Bytes()
	return result, nil
}

func (p *prover) discard(handle string) {
	delete(p.meetings, handle)
}

func decodeRequest(data []byte, value any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return errors.New("expected one JSON request per line")
	}
	return nil
}

func (p *prover) request(data []byte) (any, error) {
	invalid := errors.New("invalid request")
	type operation struct {
		Op string `json:"op"`
	}
	var header operation
	if err := json.Unmarshal(data, &header); err != nil {
		return nil, invalid
	}
	switch header.Op {
	case "seal":
		var req struct {
			operation
			Context string          `json:"context"`
			Points  map[string]*int `json:"points"`
		}
		if err := decodeRequest(data, &req); err != nil {
			return nil, invalid
		}
		return p.seal(req.Context, req.Points)
	case "prove":
		var req struct {
			operation
			Handle      string `json:"handle"`
			FinalChoice *int   `json:"finalChoice"`
			Outcome     *int   `json:"outcome"`
		}
		if err := decodeRequest(data, &req); err != nil || req.Handle == "" || req.FinalChoice == nil || req.Outcome == nil {
			return nil, invalid
		}
		return p.prove(req.Handle, *req.FinalChoice, *req.Outcome)
	case "discard":
		var req struct {
			operation
			Handle string `json:"handle"`
		}
		if err := decodeRequest(data, &req); err != nil || req.Handle == "" {
			return nil, invalid
		}
		if meeting := p.meetings[req.Handle]; meeting != nil {
			*meeting = sealedMeeting{}
		}
		p.discard(req.Handle)
		return struct {
			Discarded bool `json:"discarded"`
		}{true}, nil
	default:
		return nil, invalid
	}
}

func (p *prover) serve(in io.Reader, out io.Writer) error {
	reader := bufio.NewReaderSize(in, 4096)
	encoder := json.NewEncoder(out)
	for {
		line, readErr := reader.ReadSlice('\n')
		var result any
		var err error
		switch readErr {
		case bufio.ErrBufferFull:
			// Ignore the rest of this request without accumulating it.
			for readErr == bufio.ErrBufferFull {
				_, readErr = reader.ReadSlice('\n')
			}
			if readErr != nil && readErr != io.EOF {
				return readErr
			}
			err = errors.New("request exceeds protocol line limit")
		case nil, io.EOF:
			if len(line) == 0 {
				return nil
			}
			result, err = p.request(line)
		default:
			return readErr
		}
		if err != nil {
			result = struct {
				Error string `json:"error"`
			}{err.Error()}
		}
		if err := encoder.Encode(result); err != nil {
			return err
		}
		if readErr == io.EOF {
			return nil
		}
	}
}

func run(args []string) error {
	if len(args) != 2 {
		return errors.New("usage: verdict-prover setup <new-directory> | serve <parameter-directory>")
	}
	switch args[0] {
	case "setup":
		if err := setup(args[1]); err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "Generated single-developer demo parameters; not a production ceremony.")
		return nil
	case "serve":
		pk, vk, err := loadParameters(args[1])
		if err != nil {
			return err
		}
		circuit, err := compileCircuit()
		if err != nil {
			return err
		}
		p := prover{circuit: circuit, pk: pk, vk: vk, meetings: make(map[string]*sealedMeeting)}
		return p.serve(os.Stdin, os.Stdout)
	default:
		return errors.New("unknown command; expected setup or serve")
	}
}

func main() {
	// Gnark must not write diagnostics (including solver errors) to the protocol stream.
	logger.Disable()
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
