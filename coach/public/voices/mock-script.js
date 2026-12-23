// 示範用的固定台詞。mock 不做語音辨識，學習者的字幕也來自這裡。
export const LINES = {
  talk: {
    robin: [
      'Hi! What did you get up to last weekend? I want the whole story.',
      'Nice. Whose idea was it, and what went wrong on the way?',
      'It sounds like it was worth it in the end. What did you do when you reached the top?',
      'I would have turned back. What made you keep going?',
    ],
    learner: [
      'Last weekend I go to the mountain with my friends.',
      'It was my friend idea, and the bus was late so we wait one hour.',
      'I very like the view from the top.',
      'We were tired but we want to see the sunset.',
    ],
  },
  retell: {
    robin: [
      'Let us fix one thing. You said "I go to the mountain" about last weekend. How else could you say that?',
      'That is it. Now tell me the whole story again from the start.',
      'And how did it feel at the top?',
    ],
    learner: [
      'Last weekend I went to the mountains with my friends.',
      'We went to the mountains, and we had to wait an hour for the bus.',
      'I really liked the view. It was worth it in the end.',
    ],
  },
  wrap: {
    robin: ['Your past tense was much clearer the second time. See you next time!'],
    learner: ['Thank you, see you.'],
  },
}

export const FIXES = {
  corrections: [
    {
      said: 'Last weekend I go to the mountain with my friends',
      better: 'Last weekend I went to the mountains with my friends',
      why: 'Use the past tense for something that is finished.',
      cue: 'What did you do last weekend, and who was with you?',
    },
    {
      said: 'I very like the view',
      better: 'I really liked the view',
      why: '"Very" cannot go before a verb. Use "really".',
      cue: 'How did you feel about what you could see from the top?',
    },
  ],
  chunks: [
    {
      chunk: 'worth it in the end',
      meaning: 'good enough to justify the trouble',
      example: 'The queue was long, but it was worth it in the end.',
      cue: 'It took a lot of effort. Looking back, are you glad you did it?',
    },
  ],
}
