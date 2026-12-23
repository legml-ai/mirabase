package mirabase

import (
	"context"
	"reflect"
	"testing"
)

// The packs the caller still has are named in the request, and the pack says what was left out for them.
func TestContextNamesHeldPacks(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/context", jsonReply(200, `{"pack_id":"pk_2","items":[],"route":{},
		"held":[{"pack_id":"pk_1","citation_id":"c1","path":"/release/plan.md"}]}`))
	c, _ := newTestClient(t, f)
	pack, err := c.Context(context.Background(), "plan the launch", &ContextParams{HavePackIDs: []string{"pk_1"}})
	if err != nil {
		t.Fatal(err)
	}
	if got := sentBody(t, f, "/v2/retrieval/context")["have_pack_ids"]; !reflect.DeepEqual(got, []any{"pk_1"}) {
		t.Fatalf("have_pack_ids = %v, want [pk_1]", got)
	}
	if want := []HeldPassage{{PackID: "pk_1", CitationID: "c1", Path: "/release/plan.md"}}; !reflect.DeepEqual(pack.Held, want) {
		t.Fatalf("held = %+v, want %+v", pack.Held, want)
	}
}

func TestContextLeavesHeldPacksOutByDefault(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/context", jsonReply(200, `{"pack_id":"pk_1","items":[],"route":{}}`))
	c, _ := newTestClient(t, f)
	if _, err := c.Context(context.Background(), "plan the launch", nil); err != nil {
		t.Fatal(err)
	}
	if v, ok := sentBody(t, f, "/v2/retrieval/context")["have_pack_ids"]; ok {
		t.Fatalf("have_pack_ids %v was sent although it was not set", v)
	}
}
