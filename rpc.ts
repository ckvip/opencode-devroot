import { Rpc } from "@opencode/plugin/rpc"

const rootState = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    root: { type: "string" },
    defaultRoot: { type: "string" },
    message: { type: "string" },
  },
  required: ["ok", "root", "defaultRoot", "message"],
  additionalProperties: false,
} as const

export const DevrootRpc = Rpc.define({
  id: "devroot",
  methods: {
    getRoot: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: rootState,
    },
    setRoot: {
      input: {
        type: "object",
        properties: { root: { type: "string" } },
        required: ["root"],
        additionalProperties: false,
      },
      output: rootState,
    },
  },
  events: {},
})
