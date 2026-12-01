import { aborted, scriptedProvider } from "../scripted-provider.js";

export default scriptedProvider((request) => aborted(request.abortSignal));
