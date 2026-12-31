export const agentNotes = {
  sequenceApproved:
    "The person approved this input and the others you listed. Only this one ran. Request each of the others as its own step when you reach it, with the same context and the same target label, text or keys: it runs without asking. An input you did not list asks again.",
  lookFirst: "Nothing was done: you had not seen the screen yet. Decide from this screenshot.",
  returned:
    "Nothing was done: the person used the computer and control is back with you. The screen may be different. Decide again from this screenshot.",
  handoverFinished:
    "The person used the screen and returned control to you. Check this screenshot to see what they did.",
  handoverDeclined:
    "The person did not take control of the screen. Do not ask for the same thing again in this turn. Continue without it or tell them in the chat what is missing.",
  secretFinished:
    "CodeBun finished using the secret, and this step was not run. Check this screenshot to see where the page is now before continuing.",
  interrupted:
    "The person paused you or used the mouse or keyboard during this step, so it may be incomplete. Control is back with you. Check this screenshot before continuing.",
  personActed:
    "The person used the mouse or keyboard after you pointed and has returned control. Check this screenshot to see what they did.",
  personWaiting:
    "The person has not used the mouse or keyboard since you pointed. Your pointer is still on their screen. Point again to keep waiting, or tell them in the chat what you need.",
  personBusy:
    "Nothing was done: the person is using this computer too and has not paused long enough. Decide again from this screenshot and try again.",
  screenChanged:
    "Nothing was done: the screen changed after your last screenshot. Decide again from this one.",
} as const;

export const agentRefusals = {
  activation:
    "The person refused computer control. Do not ask again in this turn and do not reach the desktop another way. Continue without it or explain what you need.",
  missingNotice:
    "CodeBun could not show the person the start notice, so it did not start. Try once more. If it fails again, tell them.",
  stopped:
    "The person stopped computer control. Do not try again in this turn. Report what was done and what is missing.",
  sequence:
    "The person refused these steps. Do not retry any of them or get the same effects another way.",
  action:
    "The person refused this step. Do not retry it or get the same effect another way. Continue without it or ask them what they prefer.",
  missingField:
    "The person is using this computer at the same time, so text and keys would go to whatever they are working on. Send x, y and target of the field or window that must receive them: CodeBun gives it the keyboard first. To keep typing where you already are, repeat the x, y and target of your last step.",
  missingScreen: (screen: number, screenCount: number) =>
    `There is no screen ${screen}. This computer has ${screenCount}, numbered from 1.`,
  lostScreens: (cause: string) =>
    `CodeBun lost the connection to the screens and released the computer (${cause}). This happens when the monitors change, for example. Take a new screenshot to start again. If it fails again, tell the person.`,
  busy: (agent: string) =>
    `${agent} is using the computer. Only one agent can use it at a time. Do other work and try again later.`,
};
