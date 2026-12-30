import { Composition } from "remotion";
import { Panico } from "./Panico";

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition id="PanicoEN" component={Panico} durationInFrames={300} fps={30} width={1280} height={720} defaultProps={{ lingua: "en" }} />
      <Composition id="PanicoPT" component={Panico} durationInFrames={300} fps={30} width={1280} height={720} defaultProps={{ lingua: "pt" }} />
    </>
  );
};
